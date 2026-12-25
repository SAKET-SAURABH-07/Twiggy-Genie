import { displayRupees, parseMoneyToPaise } from './money.ts'

/**
 * Deterministic checks around the language model. The prompt asks for the same behaviour, but a
 * prompt is a request; these run in code whatever the model decides.
 */

/** English and Hinglish ways of asking to cancel an order. */
const CANCEL_INTENT = /\b(cancel(?:led|ling|lation)?|call (?:it |the order )?off|don'?t want (?:it|the order|this order)|radd|nahi chahiye)\b|रद्द|कैंसिल/i

/**
 * `cancel_order` cannot be undone, so Genie may only call it in a turn where the customer's own
 * message asks for it (or answers "yes" to Genie's direct question about cancelling).
 */
export function customerAskedToCancel(message: string, previousAssistantMessage: string | null): boolean {
  if (CANCEL_INTENT.test(message)) return true
  const agreed = /^\s*(yes|yep|yeah|ok(?:ay)?|sure|please do|do it|go ahead|haan|ha|ji)\b/i.test(message)
  return agreed && previousAssistantMessage !== null && /\bcancel/i.test(previousAssistantMessage)
}

const AMOUNT = String.raw`(?:₹|rs\.?|inr|rupees?)?\s*(\d{1,3}(?:,\d{2,3})+|\d{2,6})(?!\d)`
// "under 30 minutes", "within 5 km" and "under 300 each" are not order totals.
const NOT_A_TOTAL = String.raw`(?!\s*(?:-|to)?\s*(?:min|mins|minutes?|hrs?|hours?|km|kms|%|people|persons?|each\b|per\b|a head))`
const LIMIT_BEFORE = new RegExp(
  String.raw`\b(?:under|below|within|less than|no more than|not more than|at most|up ?to|max(?:imum)?(?: of)?|budget(?: is| of)?)\s*:?\s*${AMOUNT}${NOT_A_TOTAL}`,
  'i',
)
const LIMIT_AFTER = new RegExp(String.raw`${AMOUNT}\s*(?:rupees?|rs\.?)?\s*(?:se kam|ke andar|tak|max(?:imum)?|or less)\b`, 'i')

const UNITS: Record<string, number> = {
  a: 1, one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10, eleven: 11, twelve: 12, fifteen: 15,
  ek: 1, do: 2, teen: 3, char: 4, chaar: 4, panch: 5, paanch: 5, chhe: 6, che: 6, saat: 7, aath: 8, nau: 9, dedh: 1.5, dhai: 2.5,
}
const TENS: Record<string, number> = {
  ten: 10, twenty: 20, thirty: 30, forty: 40, fifty: 50, sixty: 60, seventy: 70, eighty: 80, ninety: 90, pachas: 50, pachaas: 50,
}
const unit = Object.keys(UNITS).join('|')
const tens = Object.keys(TENS).join('|')
const HUNDREDS = new RegExp(String.raw`\b(${unit})[ -](?:hundred|sau)(?:(?: and)?[ -](${tens}))?\b`, 'gi')
const THOUSANDS = new RegExp(String.raw`\b(${unit})[ -](?:thousand|hazaa?r)(?:(?: and)?[ -](\d+))?\b`, 'gi')

/** "four hundred and fifty" and "teen sau" as digits, because people say prices as words, above all aloud. */
export function pricesAsDigits(message: string): string {
  return message
    .replace(HUNDREDS, (_, n: string, t?: string) => String(UNITS[n.toLowerCase()]! * 100 + (t ? TENS[t.toLowerCase()]! : 0)))
    .replace(THOUSANDS, (_, n: string, rest?: string) => String(UNITS[n.toLowerCase()]! * 1000 + Number(rest ?? 0)))
}

/** The most this customer said the whole order may cost, in paise, or null if they gave no limit. */
export function statedLimitPaise(message: string): number | null {
  const text = pricesAsDigits(message)
  const match = LIMIT_BEFORE.exec(text) ?? LIMIT_AFTER.exec(text)
  if (!match?.[1]) return null
  const rupees = Number(match[1].replace(/,/g, ''))
  return Number.isSafeInteger(rupees) && rupees > 0 ? rupees * 100 : null
}

/**
 * Notes the customer must see with a prepared order. The model is asked to mention them; whichever
 * ones its reply leaves out are appended.
 */
export function previewAdvisoryNotice(
  reply: string,
  preview: { totalPaise: number; highValue: boolean } | null,
  defaultBudget: string | null,
  limitPaise: number | null = null,
): string {
  if (!preview) return ''
  const notices: string[] = []
  const total = displayRupees(preview.totalPaise)
  if (limitPaise !== null && preview.totalPaise > limitPaise) {
    notices.push(`Note: This total of ${total} is above the ${displayRupees(limitPaise)} limit you gave.`)
  }
  if (defaultBudget !== null) {
    const budgetPaise = parseMoneyToPaise(defaultBudget)
    const escapedBudget = defaultBudget.trim().replace(/\.00$/, '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    const budgetMentioned = new RegExp(`budget|(?:₹|rs\\.?\\s*)${escapedBudget}(?:\\.00)?\\b`, 'i').test(reply)
    if (preview.totalPaise > budgetPaise && !budgetMentioned) {
      notices.push(`Note: This total of ${total} is above your usual ${displayRupees(budgetPaise)} budget.`)
    }
  }
  if (preview.highValue && !/high[- ]value|(?:above|over|exceeds?)\s*₹?\s*2,?000|₹\s*2,?000/i.test(reply)) {
    notices.push('Because this total is above ₹2,000, a separate high-value acknowledgement is required in the app before checkout.')
  }
  return notices.join(' ')
}

const PLACED_CLAIM =
  /\border (?:has been|is|was|is now) (?:now |successfully )*(?:placed|confirmed)\b|\b(?:i|we)(?:'ve| have)? (?:just |successfully )*placed (?:your|the|an|this) order\b|\border (?:placed|confirmed)(?: successfully)?[.!]/i

/** Genie can never place an order, so a claim that it did needs correcting unless a real order exists. */
export function falseOrderClaimNotice(reply: string, customerHasOrders: boolean, preparedThisTurn: boolean): string {
  if (!PLACED_CLAIM.test(reply)) return ''
  if (customerHasOrders && !preparedThisTurn) return ''
  return 'To be clear, nothing has been ordered yet. Please review and confirm the order yourself in the app.'
}

const UUID = /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi

/**
 * Shortens a real id to the number the app shows ("Order 467C36E1"), and removes any id the server
 * never produced in this customer's context.
 */
export function redactUnknownIds(reply: string, knownText: string): string {
  const known = knownText.toLowerCase()
  return reply.replace(UUID, (id) => (known.includes(id.toLowerCase()) ? id.slice(0, 8).toUpperCase() : '(number unavailable)'))
}

const HINGLISH_WORDS = /\b(hai|hain|kya|kuch|mujhe|mera|meri|chahiye|karo|kardo|kar do|dikhao|batao|bhai|yaar|nahi|nahin|aur|wala|wali|andar|jaldi|khana|bhook|teekha|meetha|thoda|zyada|kitna|kitne|kahan|abhi|haan|ek|do plate|lao|bhejo)\b/gi

export type ReplyLanguage = 'English' | 'Hinglish' | 'Hindi'

/**
 * Which language to answer in, decided from the customer's message instead of left to the model, which
 * drifts into Hindi on Indian food. One Hindi word is not enough: people write "chicken wala" in English.
 */
export function replyLanguage(message: string): ReplyLanguage {
  if (/[\u0900-\u097F]/.test(message)) return 'Hindi'
  const words = message.match(HINGLISH_WORDS)?.length ?? 0
  return words >= 2 || (words === 1 && message.trim().split(/\s+/).length <= 4) ? 'Hinglish' : 'English'
}

const YES_CORE =
  /^(yes|yeah|yep|yup|ya|ok|okay|sure|haan|haa|han|ha|ji|confirm|confirmed|approve|approved|proceed|place|book|order|go|kardo|karo|kar|do)$/
/** Words that may surround a yes without changing it. Any other word means "not a plain yes". */
const YES_FILLER =
  /^(please|pls|plz|it|this|that|the|my|a|an|now|ahead|want|to|i|am|we|lets|let|us|and|both|all|everything|right|away|done|de|dijiye|dena|dedo|theek|thik|hai|bilkul|bhai|yaar|abhi|same|rupees|rs|total|for|of|above|high|value|large|fine|great|perfect|good|looks|without|any|more|questions|asking|twiggy|genie|kijiye|mangwa|manga|bhej|le|lo)$/

/**
 * Whether a message is nothing but a clear yes. Deliberately narrow: this is what places an order from
 * chat, so "yes but make it two", "ok what's in it?" or "ok thanks" must all fall through to Genie.
 * It runs only on the customer's own typed message, never on model output or restaurant text.
 */
export function isClearYes(message: string): boolean {
  const text = message.trim()
  if (text.length === 0 || text.length > 120 || text.includes('?')) return false
  if (/^(हाँ|हां|जी|जी हाँ|जी हां|हाँ जी|ठीक है|कर दो|हाँ कर दो|हां कर दो|ऑर्डर कर दो)[।.! ]*$/.test(text)) return true
  const words = text.toLowerCase().replace(/[’']/g, '').split(/[^a-z0-9]+/).filter(Boolean)
  if (words.length === 0 || words.length > 16) return false
  const isNumber = (word: string) => /^\d+$/.test(word)
  // A bare "do", "order" or "a" is not agreement; it needs a real yes word or a full "place it".
  const agrees = words.some((w) => /^(yes|yeah|yep|yup|ya|ok|okay|sure|haan|haa|han|confirm|confirmed|approve|approved|proceed|kardo)$/.test(w)) ||
    /\b(place|order|book) (it|this|that|the order|my order|now)\b|\bgo ahead\b|\bdo it\b|\bkar do\b|\btheek hai\b/.test(words.join(' '))
  return agrees && words.every((w) => YES_CORE.test(w) || YES_FILLER.test(w) || isNumber(w))
}
