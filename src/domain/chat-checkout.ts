import type { Database } from '../db/client.ts'
import type { ToolCallMetadata } from '../db/schema/genie.ts'
import { activeChatRestrictions, restrictionNotice } from './chat-restrictions.ts'
import { covers, type Approved } from './pending-approval.ts'
import { AppError } from './errors.ts'
import { isClearYes, namesTheOrder, overLimitText, raiseHint, replyLanguage, shortRupees as rupees } from './genie-guards.ts'
import {
  approveConfirmation, createPreview, getConfirmation, getOrder, placeOrder, requestedRulesOf,
  type ApprovalKind, type ConfirmationDto, type OrderDto, type OrderSnapshot, type PreviewDto,
} from './order-service.ts'

/**
 * Saved on Genie's message that showed an order, so a "yes" can only ever answer that exact order.
 * `explicit` means the message did not end by asking to place it, so a bare yes answers something else.
 * `unchecked` names the allergens the question was about, or, at `high_value`, those already accepted for
 * this same order. It is tied to the confirmation, so it can never cover another one.
 */
export type AwaitingYes = { confirmationId: string; step: 'confirm' | 'explicit' | 'unchecked' | 'high_value'; unchecked?: string[]; requested?: OrderSnapshot['request_restrictions'] }

export type ChatCheckoutResult = {
  reply: string
  /** Set when an order now exists. */
  order: OrderDto | null
  /** Set when the customer must look again: a fresh preview, or the same one awaiting a second yes. */
  preview: PreviewDto | null
  awaiting: AwaitingYes | null
  ok: boolean
}

export function awaitingYesIn(toolCalls: ToolCallMetadata[] | null | undefined): AwaitingYes | null {
  for (const call of toolCalls ?? []) {
    const awaiting = call['awaitingYes'] as AwaitingYes | undefined
    if (awaiting && typeof awaiting.confirmationId === 'string') return awaiting
  }
  return null
}

/**
 * The "yes" that places an order, handled entirely in code. The language model never sees this path:
 * it cannot trigger it, skip it or word it.
 *
 * It runs only when Genie's last message showed a prepared order and the customer's reply is a plain
 * yes to placing it. The yes becomes the same approval the review button records, bound to the same snapshot, and
 * `placeOrder` then makes all its usual checks. An allergy the data cannot check leads to a second question,
 * and a total above ₹2,000 to one more: each yes answers one.
 * An order above `limitPaise`, the limit the customer gave in this conversation, is never placed or offered again,
 * unless it is the cart they agreed to above that limit (`approved`).
 * Returns null when the message is not such a yes, and Genie answers as usual.
 */
export async function confirmFromChat(
  db: Database,
  userId: string,
  message: string,
  lastToolCalls: ToolCallMetadata[] | null | undefined,
  clock: () => Date,
  limitPaise: number | null = null,
  approved: Approved | null = null,
): Promise<ChatCheckoutResult | null> {
  const awaiting = awaitingYesIn(lastToolCalls)
  if (!awaiting || !isClearYes(message)) return null
  if (awaiting.step === 'explicit' && !namesTheOrder(message)) return null
  const hinglish = replyLanguage(message) !== 'English'
  const say = (english: string, hindi: string) => (hinglish ? hindi : english)
  const summary = (p: PreviewDto) => `${p.snapshot.items.map((i) => `${i.quantity} × ${i.name}`).join(', ')} from ${p.snapshot.restaurant.name}`

  const overLimit = (totalPaise: number, limit: number): ChatCheckoutResult => ({
    reply: `${overLimitText(null, totalPaise, limit, replyLanguage(message))} ${say('I have not placed it.', 'Isliye maine order nahi kiya.')} ${raiseHint(totalPaise, replyLanguage(message))}`,
    order: null, preview: null, awaiting: null, ok: false,
  })

  const tooDear = (order: { totalPaise: number; snapshot: OrderSnapshot }) =>
    limitPaise !== null && order.totalPaise > limitPaise && !covers(approved, order.snapshot.items.map((i) => ({ dishId: i.dish_id, quantity: i.quantity })), order.totalPaise)

  // Kept with the question as well, because a changed profile deletes the confirmation.
  let requested = awaiting.requested && requestedRulesOf({ request_restrictions: awaiting.requested })
  const askAgain = async (why: string, whyHindi: string): Promise<ChatCheckoutResult> => {
    try {
      const preview = await createPreview(db, userId, { clock, requested, askAboutUncheckedLater: true })
      if (tooDear(preview)) return overLimit(preview.totalPaise, limitPaise!)
      const total = rupees(preview.totalPaise)
      return {
        reply: say(
          `${why} I have checked it again: ${summary(preview)}, **${total}** including delivery. Shall I place this order?`,
          `${whyHindi} Maine dobara check kiya: ${summary(preview)}, delivery ke saath **${total}**. Kya main yeh order kar doon?`,
        ),
        order: null, preview, awaiting: { confirmationId: preview.confirmationId, step: 'confirm' }, ok: false,
      }
    } catch (error) {
      if (!(error instanceof AppError)) throw error
      return { reply: `${say(why, whyHindi)} ${error.message}`, order: null, preview: null, awaiting: null, ok: false }
    }
  }

  let confirmation: ConfirmationDto
  try {
    confirmation = await getConfirmation(db, userId, awaiting.confirmationId, new Date())
  } catch (error) {
    if (error instanceof AppError && error.code === 'CONFIRMATION_NOT_FOUND') {
      return await askAgain('Your cart or details changed since I prepared that.', 'Uske baad aapka cart ya details badal gaye.')
    }
    throw error
  }
  requested = requestedRulesOf(confirmation.snapshot)
  // "Yes, place the ₹300 order" is not a yes to an order of ₹373.
  if (!isClearYes(message, confirmation.totalPaise)) return null
  if (confirmation.orderId) {
    const order = await getOrder(db, userId, confirmation.orderId)
    return { reply: say('That order is already placed. No need to confirm again.', 'Yeh order pehle hi ho chuka hai.'), order, preview: null, awaiting: null, ok: true }
  }
  if (tooDear(confirmation)) return overLimit(confirmation.totalPaise, limitPaise!)
  if (confirmation.state === 'EXPIRED') {
    return await askAgain('That price was held for 10 minutes and has expired.', 'Woh price 10 minute ke liye tha aur ab expire ho gaya.')
  }

  const total = rupees(confirmation.totalPaise)
  const accepted = awaiting.step === 'unchecked' || awaiting.step === 'high_value' ? awaiting.unchecked ?? [] : []
  const chat = await activeChatRestrictions(db, userId)
  const shown: PreviewDto = { ...confirmation, ...restrictionNotice(chat) }
  const askAboutUnchecked = async (words: string[]): Promise<ChatCheckoutResult> => {
    await approve(db, userId, confirmation, 'NORMAL')
    const list = words.join(', ')
    return {
      reply: say(
        `I can't check this order for ${list}. The restaurant data doesn't cover it, so these dishes may contain it. ${confirmation.highValue ? "Do you want to continue anyway? I'll ask you to confirm the total next." : 'Do you want to place this order anyway?'}`,
        `Main is order ko ${list} ke liye check nahi kar sakta. Restaurant ke data mein yeh jaankari nahi hai, isliye in dishes mein yeh ho sakta hai. ${confirmation.highValue ? 'Kya phir bhi aage badhein? Iske baad main total confirm karunga.' : 'Kya phir bhi yeh order kar doon?'}`,
      ),
      order: null, preview: shown, awaiting: { confirmationId: confirmation.confirmationId, step: 'unchecked', unchecked: words }, ok: true,
    }
  }
  const { unsupported, unspecified } = chat
  // With an unnamed allergy nothing can be placed, so there is nothing to ask: `placeOrder` says why.
  if (!unspecified && unsupported.some((word) => !accepted.includes(word))) return await askAboutUnchecked(unsupported)
  if (!unspecified && confirmation.highValue && awaiting.step !== 'high_value') {
    await approve(db, userId, confirmation, 'NORMAL')
    return {
      reply: say(
        `One more check, because this is a large order: the total is **${total}**, which is above ₹2,000. Are you sure you want to place it?`,
        `Ek baar aur pooch raha hoon, kyunki yeh bada order hai: total **${total}** hai, ₹2,000 se zyada. Kya pakka order karna hai?`,
      ),
      order: null, preview: shown, awaiting: { confirmationId: confirmation.confirmationId, step: 'high_value', ...(accepted.length > 0 ? { unchecked: accepted } : {}) }, ok: true,
    }
  }

  try {
    await approve(db, userId, confirmation, 'NORMAL')
    if (confirmation.highValue) await approve(db, userId, confirmation, 'HIGH_VALUE')
    const order = await placeOrder(db, userId, confirmation.confirmationId, {
      clock, idempotencyKey: `chat-${confirmation.confirmationId}`, auditNote: 'order placed; customer said yes in chat', acknowledgedUnchecked: accepted,
    })
    const eta = order.etaMinutes ? say(` It should arrive in about ${order.etaMinutes} minutes.`, ` Lagbhag ${order.etaMinutes} minute mein pahunch jayega.`) : ''
    return {
      reply: say(
        `Done! Your order with **${order.restaurantName}** is placed. The total is **${total}**.${eta} I will post updates here.`,
        `Ho gaya! **${order.restaurantName}** se aapka order place ho gaya. Total **${total}** hai.${eta} Updates yahin milte rahenge.`,
      ),
      order, preview: null, awaiting: null, ok: true,
    }
  } catch (error) {
    if (!(error instanceof AppError)) throw error
    // Mentioned between the check above and the order: ask about it too.
    if (error.code === 'UNVERIFIED_ALLERGEN') return await askAboutUnchecked((error.details as { unsupported: string[] }).unsupported)
    if (['CART_CHANGED', 'SNAPSHOT_MISMATCH', 'CONFIRMATION_EXPIRED', 'CART_NOT_ACTIVE', 'CONFIRMATION_NOT_FOUND'].includes(error.code)) {
      return await askAgain('Something changed since I prepared that, so I have not placed it.', 'Beech mein kuch badal gaya, isliye maine order nahi kiya.')
    }
    return { reply: say(`I could not place it: ${error.message}`, `Order nahi ho paya: ${error.message}`), order: null, preview: null, awaiting: null, ok: false }
  }
}

async function approve(db: Database, userId: string, confirmation: ConfirmationDto, kind: ApprovalKind): Promise<void> {
  if (confirmation.approvals.includes(kind)) return
  try {
    await approveConfirmation(db, userId, confirmation.confirmationId, kind, confirmation.snapshotHash)
  } catch (error) {
    if (!(error instanceof AppError && error.code === 'ALREADY_APPROVED')) throw error
  }
}
