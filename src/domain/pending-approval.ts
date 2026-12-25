/**
 * A cart change that is waiting for the customer to agree to going over their limit.
 *
 * The server writes down exactly what it asked about, on its own message, and carries it out itself when the
 * customer agrees. The language model takes no part, so it cannot forget the dish or the number, or swap them.
 *
 * - It lives in `messages.tool_calls`, so it belongs to one conversation of one customer.
 * - Only the reply that directly follows the question can answer it. Turns take the customer's profile row in
 *   order, so of two messages sent at once only one finds it.
 * - It expires, prices and availability are read again, and a changed total is asked about again.
 * - It adds to the cart, or prepares an order. It never places one.
 */
import { heldBackIn, holds, namesNothing, quantityChangesIn } from './cart-request.ts'
import { MAX_ITEM_QUANTITY, type CartDto } from './cart-service.ts'
import { amountAgreed, cartNowText, isClearYes, isNegated, namesDish, pricesAsDigits, replyLanguage, shortRupees, statedLimitPaise, type ReplyLanguage } from './genie-guards.ts'
import type { McpToolCallResult } from './mcp-bridge.ts'
import { DELIVERY_FEE_PAISE, parseMoneyToPaise } from './money.ts'
import type { PreviewDto } from './order-service.ts'

/** The same time a prepared order holds its price. */
export const PENDING_TTL_MS = 10 * 60_000

export type PendingLine = { dishId: string; name: string; quantity: number; unitPricePaise: number }
export type Quantities = Array<{ dishId: string; quantity: number }>

export type PendingApproval = {
  restaurantId: string
  restaurantName: string
  /** The cart when the question was asked. */
  base: Quantities
  /** The whole cart the customer was asked about, at the prices quoted. */
  target: PendingLine[]
  totalPaise: number
  limitPaise: number
  /** Whether they asked for an order, so one is prepared (never placed) once the dishes are in. */
  prepare: boolean
  /** The message that asked for it. */
  request: string
  expiresAt: string
}

/** A cart the customer agreed to although it is above their limit. It covers that cart, or less of it, only. */
export type Approved = { items: Quantities; totalPaise: number }

export const quantitiesOf = (cart: CartDto | null): Quantities => (cart?.items ?? []).map(({ dishId, quantity }) => ({ dishId, quantity }))
const totalOf = (lines: PendingLine[]) => lines.reduce((sum, line) => sum + line.unitPricePaise * line.quantity, lines.length > 0 ? DELIVERY_FEE_PAISE : 0)
const quantityIn = (items: Quantities, dishId: string) => items.find((i) => i.dishId === dishId)?.quantity ?? 0
const sameQuantities = (a: Quantities, b: Quantities) => a.length === b.length && a.every((i) => quantityIn(b, i.dishId) === i.quantity)

export function covers(approved: Approved | null, items: Quantities, totalPaise: number): boolean {
  return approved !== null && items.length > 0 && totalPaise <= approved.totalPaise && items.every((i) => i.quantity <= quantityIn(approved.items, i.dishId))
}

function metadata<T>(toolCalls: unknown, key: string): T | null {
  if (!Array.isArray(toolCalls)) return null
  for (const call of toolCalls) {
    const found = (call as Record<string, unknown> | null)?.[key]
    if (found && typeof found === 'object') return found as T
  }
  return null
}

export const pendingIn = (toolCalls: unknown): PendingApproval | null => {
  const found = metadata<PendingApproval>(toolCalls, 'pending')
  return found && Array.isArray(found.target) && Array.isArray(found.base) && typeof found.totalPaise === 'number' ? found : null
}

/** The approval that holds now. A new limit from the customer, or an order, ends it. */
export function approvalInForce(rows: Array<{ role: string; content: string; toolCalls?: unknown }>): Approved | null {
  return rows.reduce<Approved | null>((approved, row) => {
    if (row.role === 'user') return statedLimitPaise(row.content) !== null && amountAgreed(row.content) === null ? null : approved
    if (Array.isArray(row.toolCalls) && row.toolCalls.some((call) => (call as { name?: unknown } | null)?.name === 'order_placed')) return null
    return metadata<Approved>(row.toolCalls, 'approved') ?? approved
  }, null)
}

/** The dishes the question is about: those that end with another quantity than they had. */
export const changedLines = (pending: PendingApproval) => pending.target.filter((line) => line.quantity !== quantityIn(pending.base, line.dishId))

const listed = (lines: Array<{ name: string; quantity: number }>) => lines.map((line) => `${line.quantity} × ${line.name}`).join(', ')

/** The one question, worded in code. A yes to it means exactly this. */
export function pendingQuestion(pending: PendingApproval, language: ReplyLanguage): string {
  const lines = changedLines(pending)
  const what = listed(lines.length > 0 ? lines : pending.target)
  const total = shortRupees(pending.totalPaise)
  const changes = lines.some((line) => quantityIn(pending.base, line.dishId) > 0)
  return {
    English: `Shall I ${changes ? 'make it' : 'add'} ${what} from ${pending.restaurantName} for ${total}?`,
    Hinglish: `Kya main ${pending.restaurantName} se ${what} ${total} mein ${changes ? 'kar' : 'add kar'} doon?`,
    Hindi: `क्या मैं ${pending.restaurantName} से ${what} ${total} में ${changes ? 'कर' : 'जोड़'} दूँ?`,
  }[language]
}

/** Total, limit and difference, then the question. */
function quote(pending: PendingApproval, language: ReplyLanguage, note = ''): string {
  const [total, limit, over] = [pending.totalPaise, pending.limitPaise, pending.totalPaise - pending.limitPaise].map(shortRupees)
  const above = pending.totalPaise > pending.limitPaise
  const figures = {
    English: `The total would be ${total} with delivery${above ? `, ${over} above your ${limit} limit` : ''}.`,
    Hinglish: `Delivery samet total ${total} hoga${above ? `, aapki ${limit} limit se ${over} zyada` : ''}.`,
    Hindi: `डिलीवरी सहित कुल ${total} होगा${above ? `, आपकी ${limit} सीमा से ${over} ज़्यादा` : ''}।`,
  }[language]
  return [note, figures, pendingQuestion(pending, language)].filter(Boolean).join(' ')
}

export type PendingAnswer =
  | { kind: 'yes'; noOrder: boolean }
  | { kind: 'no' }
  | { kind: 'quantity'; how: 'set' | 'more' | 'fewer'; count: number; noOrder: boolean }
  /** They have not decided. */
  | { kind: 'unsure' }
  /** Something else. The question is dropped and Genie answers as usual. */
  | { kind: 'other' }

const REJECTS = /^(?:no(?! (?:problem|issues?|worries))|nope|nah|nahi|nahin|na)(?![\p{L}\p{M}])|(?<![\p{L}])(?:leave (?:it|that)|rehne (?:do|dijiye|de)|chh?od(?: do| dijiye| de|o)|cancel (?:it|that)|^cancel(?=[.! ]*$)|^(?:nhi|not needed)|r(?:e)?hne (?:do|de)|skip (?:it|that)|(?:do not|don'?t) add|mat (?:karo|kariye|add|jodo|daalo)|add mat|nahi chahiye|stay (?:within|under|below)|keep (?:it )?(?:within|under|below))(?![\p{L}])|^(?:नहीं|मत|रहने दो)/u
const UNSURE = /^(?:h+m+|u+m+|maybe|not sure|let me (?:think|see)|i(?:'| a)?m not sure|pata nahi|soch(?:ta|ti| ke| kar| lene| lun)\w*|dekht[ei]\w*|wait|ruko)(?![\p{L}])|^\?+$|(?<![\p{L}])(?:how much|kitn[aei]|why|kyun|delivery (?:fee|charges?)|breakup)(?![\p{L}])/u
/** "Okay to go over budget", with no amount of its own: it can only mean the amount just asked about. */
const OVER_IS_FINE = /(?<![\p{L}])(?:go(?:ing)? (?:over|above) (?:the |my )?(?:budget|limit)|(?:over|above) (?:the |my )?(?:budget|limit) is (?:fine|ok|okay)|exceed (?:the |my )?(?:budget|limit)|(?:budget|limit) se (?:zyada|upar|bahar)\b.*\b(?:chalega|theek|thik|ok))(?![\p{L}])/u

/**
 * The short ways people agree. Used only as the answer to the amount question, never to place an order. The whole
 * message has to be made of these words, so one word about anything else means it is not a yes.
 */
const AGREEING = new Set('yes yess yeah yup yep y ok okay okk sure fine done alright ha haa haan han haanji hanji theek thik tik sahi bilkul chalega chalta proceed confirm kardo karde kijiye works go add 👍 हाँ हां ठीक चलेगा बिल्कुल'.split(' '))
const BESIDE = new Set("ji hai h he bhai please pls plz it them that that's thats is for me ahead with then toh to kar karo kariye karein do dijiye बिल्कुल है जी".split(' '))
function agreesBriefly(text: string, totalPaise: number, both: boolean): boolean {
  const amount = String(totalPaise / 100).replace('.', String.raw`\.`)
  const words = text
    .replace(/\b(?:no problem|no issues?|no worries|koi (?:baat|dikkat|problem) (?:nahi|nahin))\b/g, ' ')
    .replace(new RegExp(String.raw`(?<![\d.,])(?:₹|rs\.? ?)?${amount}(?![\d]|[.,]\d)`, 'g'), ' ')
    .replace(/\b(?:kar|kr|daal|dal|le) ?(?:do|dijiye|lo|de)\b|\bkrdo\b/g, ' kardo ')
    .replace(both ? /\b(?:both|dono)\b/g : /(?!)/g, ' ')
    .split(/[\s,.!।]+/).filter(Boolean)
  return words.some((word) => AGREEING.has(word)) && words.every((word) => AGREEING.has(word) || BESIDE.has(word)) && !/\bha(?: ha)+\b/.test(text)
}

/** Whether the message is a yes to this amount. A different amount never is. */
function agrees(text: string, totalPaise: number): boolean {
  const named = amountAgreed(text)
  if (named !== null) return named >= totalPaise
  const rupees = String(totalPaise / 100).replace('.', String.raw`\.`)
  const plain = text
    // The exact amount without its ₹ sign is still that amount.
    .replace(new RegExp(String.raw`(?<![\d₹.,])${rupees}(?![\d]|[.,]\d)`, 'g'), `₹${totalPaise / 100}`)
    .replace(/\bwith (?=₹)/g, '')
    .replace(/\badd (?:it|them|that|this)\b/g, 'do it')
    .replace(/\b(?:add|daal|dal|jod) (?=(?:kar ?)?(?:do|dijiye|dein|de)\b)/g, 'kar ')
    .replace(/\bkar kar\b/g, 'kar')
  if (isClearYes(plain, totalPaise)) return true
  if (/^₹\d+(?:\.\d+)?[.! ]*$/.test(plain)) return parseMoneyToPaise(plain.replace(/[^\d.]/g, '').replace(/\.$/, '')) === totalPaise
  return OVER_IS_FINE.test(text) && !isNegated(text) && !/\?/.test(text)
}

export function answerToPending(message: string, pending: PendingApproval): PendingAnswer {
  let text = pricesAsDigits(message).toLowerCase().replace(/[’‘]/g, "'").replace(/\s+/g, ' ').trim()
  const held = heldBackIn(text)
  const noOrder = held.noOrder
  if (held.noOrder || held.noNewDish) text = held.rest
  if (!text) return noOrder ? { kind: 'no' } : { kind: 'other' }
  const lines = changedLines(pending)
  const changes = quantityChangesIn(text).filter((change) => holds(change, lines.map((line) => line.name)))
  // "₹306 theek hai … Bhel Puri quantity 2 add karo" repeats the offer in full: that amount, that dish, that number.
  const repeated = lines.length === 1 && changes.length > 0 && !/(?<![\p{L}])(?:aur|more|another|extra|zyada|kam|less|fewer)(?![\p{L}])|और/u.test(changes.map((change) => change.clause).join(' '))
    && changes.every((change) => change.kind !== 'fewer' && change.count === lines[0]!.quantity && (namesNothing(change.clause) || namesDish(change.clause, lines[0]!.name)))
  if (repeated && amountAgreed(text) === pending.totalPaise) return { kind: 'yes', noOrder }
  if (changes.length > 0) {
    const [line] = lines
    const [change] = changes
    if (changes.length !== 1 || lines.length !== 1 || !line || !change) return { kind: 'other' }
    return namesNothing(change.clause) || namesDish(change.clause, line.name) ? { kind: 'quantity', how: change.kind, count: change.count, noOrder } : { kind: 'other' }
  }
  if (REJECTS.test(text)) return { kind: 'no' }
  const stated = statedLimitPaise(text)
  if (stated !== null && amountAgreed(text) === null) return stated < pending.totalPaise && /\b(?:andar|within|stay|keep|hi rakh)/.test(text) ? { kind: 'no' } : { kind: 'other' }
  const both = lines.length > 0 && lines.reduce((sum, line) => sum + line.quantity, 0) === 2
  if (agrees(text, pending.totalPaise) || (amountAgreed(text) === null && agreesBriefly(text, pending.totalPaise, both))) return { kind: 'yes', noOrder }
  return UNSURE.test(text) ? { kind: 'unsure' } : { kind: 'other' }
}

/** Failures the shop's own rules word for the customer. Anything else is not shown to them. */
const CUSTOMER_WORDED = new Set(['ALLERGEN_VIOLATION', 'DIETARY_VIOLATION', 'RESTAURANT_CLOSED', 'RESTAURANT_NOT_ORDERABLE', 'RESTAURANT_UNAVAILABLE', 'CITY_MISMATCH', 'CART_RESTAURANT_MISMATCH', 'DISH_NOT_FOUND', 'INVALID_QUANTITY', 'ALLERGY_UNSPECIFIED', 'UNVERIFIED_ALLERGEN'])

export type ServerStep = { name: string; arguments: Record<string, unknown>; result: McpToolCallResult }

export type Settled = {
  reply: string
  steps: ServerStep[]
  /** The cart as last read, or null when it could not be read. */
  cart: CartDto | null
  preview: PreviewDto | null
  /** Set when a question is still standing. */
  pending: PendingApproval | null
  /** Set when the customer's yes was carried out. */
  approved: Approved | null
}

export type SettleInput = {
  pending: PendingApproval
  answer: Exclude<PendingAnswer, { kind: 'other' }>
  message: string
  now: Date
  /** The limit in force, which may have changed since the question. */
  limitPaise: number | null
  call: (name: string, args: Record<string, unknown>) => Promise<McpToolCallResult>
  prepare: (maxTotalPaise: number) => Promise<McpToolCallResult>
}

const isCart = (value: unknown): value is CartDto => Boolean(value && typeof value === 'object' && Array.isArray((value as CartDto).items) && typeof (value as CartDto).totalPaise === 'number')

/** Carries out the answer to a pending question. Every word about what happened comes from the cart read back. */
export async function settlePending(input: SettleInput): Promise<Settled> {
  const { pending, answer, message, now, limitPaise } = input
  const language = replyLanguage(message)
  const say = (English: string, Hinglish: string, Hindi: string) => ({ English, Hinglish, Hindi })[language]
  const steps: ServerStep[] = []
  const readCart = async () => {
    const read = await input.call('view_cart', {}).catch(() => null)
    return read?.ok && isCart(read.structured) ? read.structured : null
  }
  let cart = await readCart()
  const cartSentence = () => (cart ? cartNowText({ items: cart.items, restaurant: cart.restaurant?.name ?? '', totalPaise: cart.totalPaise }, language) : '')
  const ended = (reply: string, extra: Partial<Settled> = {}): Settled => ({ reply, steps, cart, preview: null, pending: null, approved: null, ...extra })
  const limit = limitPaise ?? pending.limitPaise
  const what = () => listed(changedLines(pending))

  if (answer.kind === 'no') {
    return ended([
      say(`Okay, I haven't added ${what()}.`, `Theek hai, maine ${what()} add nahi kiya.`, `ठीक है, मैंने ${what()} नहीं जोड़ा।`),
      cartSentence(),
      say(`What would you like within ${shortRupees(limit)}?`, `${shortRupees(limit)} ke andar kya chahiye?`, `${shortRupees(limit)} के अंदर क्या चाहिए?`),
    ].join(' '))
  }
  if (answer.kind === 'unsure') return ended(quote(pending, language, say('Nothing has changed yet.', 'Abhi kuch change nahi hua hai.', 'अभी कुछ नहीं बदला है।')), { pending })
  if (!cart) {
    return ended(say("I couldn't read your cart just now, so I haven't changed it. Please try again.", 'Abhi cart read nahi ho paya, isliye maine kuch change nahi kiya. Dobara try karein.', 'अभी कार्ट नहीं पढ़ा जा सका, इसलिए मैंने कुछ नहीं बदला। फिर से कोशिश करें।'), { pending })
  }

  let target = pending.target
  if (answer.kind === 'quantity') {
    const line = changedLines(pending)[0]!
    const wanted = answer.how === 'set' ? answer.count : answer.how === 'more' ? line.quantity + answer.count : line.quantity - answer.count
    const before = quantityIn(pending.base, line.dishId)
    if (wanted <= before) return await settlePending({ ...input, answer: { kind: 'no' } })
    if (wanted > MAX_ITEM_QUANTITY) return ended(say(`I can add at most ${MAX_ITEM_QUANTITY} of a dish.`, `Ek dish zyada se zyada ${MAX_ITEM_QUANTITY} add ho sakti hai.`, `एक डिश ज़्यादा से ज़्यादा ${MAX_ITEM_QUANTITY} जोड़ी जा सकती है।`), { pending })
    target = target.map((l) => (l.dishId === line.dishId ? { ...l, quantity: wanted } : l))
  }

  // Already as asked, for instance when an earlier answer was carried out but its reply never arrived.
  if (sameQuantities(quantitiesOf(cart), target) && cart.totalPaise === totalOf(target)) {
    return ended(`${say('That is already done.', 'Woh pehle hi ho chuka hai.', 'वह पहले ही हो चुका है।')} ${cartSentence()}`, { approved: { items: quantitiesOf(cart), totalPaise: cart.totalPaise } })
  }

  // Prices, opening hours and the customer's rules are read again before anything is added.
  const menu = await input.call('get_menu', { restaurantId: pending.restaurantId }).catch(() => null)
  const offered = menu?.ok ? (menu.structured as { restaurant?: { isOrderable?: unknown }; items?: Array<{ id: string; price: string }> } | null) : null
  if (!offered?.items) {
    return ended(`${say("I couldn't check today's price just now, so I haven't added anything. Please try again.", 'Abhi price check nahi ho paya, isliye maine kuch add nahi kiya. Dobara try karein.', 'अभी कीमत जाँची नहीं जा सकी, इसलिए मैंने कुछ नहीं जोड़ा। फिर से कोशिश करें।')}`, { pending })
  }
  if (offered.restaurant?.isOrderable === false) {
    return ended(say(`${pending.restaurantName} can't take orders right now, so I haven't added anything. Shall I look for something similar that is open?`, `${pending.restaurantName} abhi order nahi le raha, isliye maine kuch add nahi kiya. Kya main koi khula restaurant dhoondhoon?`, `${pending.restaurantName} अभी ऑर्डर नहीं ले रहा, इसलिए मैंने कुछ नहीं जोड़ा। क्या मैं कोई खुला रेस्टोरेंट ढूँढूँ?`))
  }

  const changed = new Set(target.filter((line) => line.quantity > quantityIn(pending.base, line.dishId)).map((line) => line.dishId))
  const gone = target.filter((line) => changed.has(line.dishId) && !offered.items!.some((dish) => dish.id === line.dishId))
  if (gone.length > 0) {
    const names = gone.map((line) => line.name).join(', ')
    return ended(say(`${names} is no longer available to you at ${pending.restaurantName}, so I haven't added anything. Shall I suggest something else?`, `${names} ab ${pending.restaurantName} par available nahi hai, isliye maine kuch add nahi kiya. Kya main kuch aur suggest karoon?`, `${names} अब ${pending.restaurantName} पर उपलब्ध नहीं है, इसलिए मैंने कुछ नहीं जोड़ा। क्या मैं कुछ और सुझाऊँ?`))
  }

  // The same change, made to the cart as it is now, at today's prices.
  const current = cart
  const moved = !sameQuantities(quantitiesOf(current), pending.base)
  if (moved && current.items.length > 0 && current.restaurant?.id !== pending.restaurantId) {
    return ended(`${say(`Your cart now has dishes from another restaurant, so I haven't added anything from ${pending.restaurantName}.`, `Aapke cart mein ab doosre restaurant ki dishes hain, isliye maine ${pending.restaurantName} se kuch add nahi kiya.`, `आपके कार्ट में अब दूसरे रेस्टोरेंट की डिश हैं, इसलिए मैंने ${pending.restaurantName} से कुछ नहीं जोड़ा।`)} ${cartSentence()}`)
  }
  const priceOf = (line: PendingLine) => {
    const dish = offered.items!.find((d) => d.id === line.dishId)
    return dish ? parseMoneyToPaise(dish.price) : current.items.find((i) => i.dishId === line.dishId)?.unitPricePaise ?? line.unitPricePaise
  }
  const wanted: PendingLine[] = target.map((line) => ({
    ...line,
    unitPricePaise: priceOf(line),
    quantity: changed.has(line.dishId) ? quantityIn(quantitiesOf(current), line.dishId) + line.quantity - quantityIn(pending.base, line.dishId) : quantityIn(quantitiesOf(current), line.dishId),
  })).filter((line) => line.quantity > 0)
  for (const item of current.items) {
    if (!wanted.some((line) => line.dishId === item.dishId) && !pending.base.some((b) => b.dishId === item.dishId)) {
      wanted.push({ dishId: item.dishId, name: item.name, quantity: item.quantity, unitPricePaise: item.unitPricePaise })
    }
  }
  const total = totalOf(wanted)
  const next: PendingApproval = { ...pending, base: quantitiesOf(current), target: wanted, totalPaise: total, limitPaise: limit, expiresAt: new Date(now.getTime() + PENDING_TTL_MS).toISOString() }

  // A yes covers the amount that was quoted, and only for a while.
  const expired = now.getTime() > Date.parse(pending.expiresAt)
  const newAmount = answer.kind === 'quantity' ? total > limit : total !== pending.totalPaise
  if (expired || newAmount || moved) {
    const note = expired ? say('That quote was held for 10 minutes and has expired.', 'Woh quote 10 minute ke liye tha aur expire ho gaya.', 'वह कीमत 10 मिनट के लिए थी और अब समाप्त हो गई है।')
      : moved ? say('Your cart has changed since I asked.', 'Poochne ke baad aapka cart badal gaya hai.', 'पूछने के बाद आपका कार्ट बदल गया है।')
        : answer.kind === 'quantity' ? '' : say('The price has changed since I asked.', 'Poochne ke baad price badal gaya hai.', 'पूछने के बाद कीमत बदल गई है।')
    return ended(quote(next, language, `${note} ${say("I haven't added it yet.", 'Abhi add nahi kiya hai.', 'अभी नहीं जोड़ा है।')}`.trim()), { pending: next })
  }

  // Make the change, one dish at a time, and believe only the cart that comes back.
  const done: Array<{ dishId: string; was: number }> = []
  let failure: McpToolCallResult | null = null
  let unknown = false
  const changes = wanted.filter((line) => line.quantity !== quantityIn(quantitiesOf(current), line.dishId))
  for (const line of changes) {
    const was = quantityIn(quantitiesOf(cart), line.dishId)
    const name = was === 0 ? 'add_to_cart' : 'update_cart_item'
    const args = was === 0 ? { restaurantId: pending.restaurantId, dishId: line.dishId, quantity: line.quantity } : { dishId: line.dishId, quantity: line.quantity }
    let result: McpToolCallResult
    try {
      result = await input.call(name, args)
    } catch {
      result = { ok: false, isError: true, contentText: '', structured: null, errorCode: 'RESULT_UNKNOWN', errorMessage: 'No answer was received.' }
    }
    // A reply may be lost after the change was made, so the cart is read rather than the call sent again.
    const after = result.ok && isCart(result.structured) ? result.structured : await readCart()
    if (!after) {
      unknown = true
      steps.push({ name, arguments: args, result })
      break
    }
    cart = after
    const happened = quantityIn(quantitiesOf(after), line.dishId) === line.quantity
    steps.push({ name, arguments: args, result: happened ? { ok: true, isError: false, contentText: JSON.stringify(after), structured: after } : result.ok ? { ...result, ok: false, isError: true, errorCode: 'NOT_CHANGED', errorMessage: 'The cart did not change as asked.' } : result })
    if (!happened) {
      failure = result
      break
    }
    done.push({ dishId: line.dishId, was })
  }
  if (unknown) {
    return ended(say("I couldn't confirm whether your cart changed. Please check the cart before asking again.", 'Main confirm nahi kar paya ki cart badla ya nahi. Dobara bolne se pehle cart check kar lijiye.', 'मैं पक्का नहीं कर सका कि कार्ट बदला या नहीं। दोबारा कहने से पहले कार्ट देख लें।'), { cart: null, pending: next })
  }
  if (failure || !sameQuantities(quantitiesOf(cart), wanted) || cart.totalPaise !== total) {
    for (const { dishId, was } of done.reverse()) {
      const undone = await input.call('update_cart_item', { dishId, quantity: was }).catch(() => null)
      if (undone?.ok && isCart(undone.structured)) cart = undone.structured
    }
    const reason = failure?.errorCode && CUSTOMER_WORDED.has(failure.errorCode) ? failure.errorMessage ?? '' : ''
    const restored = sameQuantities(quantitiesOf(cart), quantitiesOf(current))
    return ended([
      say(`I couldn't add ${what()}.`, `Main ${what()} add nahi kar paya.`, `मैं ${what()} नहीं जोड़ सका।`),
      reason, cartSentence(),
      restored && !reason ? say('Say "yes" to try again.', 'Dobara try karne ke liye "haan" likhiye.', 'फिर से कोशिश करने के लिए "हाँ" लिखें।') : '',
    ].filter(Boolean).join(' '), { pending: restored && !reason ? next : null })
  }

  const approved: Approved = { items: quantitiesOf(cart), totalPaise: cart.totalPaise }
  const added = say(`Done, I've ${current.items.some((i) => changed.has(i.dishId)) ? 'updated' : 'added'} ${listed(wanted.filter((l) => changed.has(l.dishId)))}.`, `Ho gaya, ${listed(wanted.filter((l) => changed.has(l.dishId)))} cart mein hai.`, `हो गया, ${listed(wanted.filter((l) => changed.has(l.dishId)))} कार्ट में है।`)
  if (pending.prepare && !answer.noOrder) {
    const prepared = await input.prepare(approved.totalPaise).catch(() => null)
    if (prepared) steps.push({ name: 'preview_order', arguments: {}, result: prepared })
    if (prepared?.ok && typeof (prepared.structured as PreviewDto | null)?.confirmationId === 'string') {
      const preview = prepared.structured as PreviewDto
      return ended(`${added} ${cartSentence()} ${say('Shall I place this order?', 'Kya main yeh order place kar doon?', 'क्या मैं यह ऑर्डर प्लेस कर दूँ?')}`, { approved, preview })
    }
  }
  return ended(`${added} ${cartSentence()} ${say('Nothing is ordered yet. Say "place the order" when you are ready.', 'Abhi order nahi hua hai. Order karne ke liye "place the order" likhiye.', 'अभी ऑर्डर नहीं हुआ है। तैयार हों तो "place the order" लिखें।')}`, { approved })
}
