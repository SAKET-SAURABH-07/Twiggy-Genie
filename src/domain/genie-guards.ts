import { aboutPartOfDish, heldBackIn, holds, quantitiesWanted, quantityChangesIn, quantityOffered } from './cart-request.ts'
import { allergensNamed } from './chat-restrictions.ts'
import { allergensFor } from './guardrails.ts'
import { DELIVERY_FEE_PAISE, displayRupees, parseMoneyToPaise } from './money.ts'

/**
 * Deterministic checks around the language model. The prompt asks for the same behaviour, but a
 * prompt is a request; these run in code whatever the model decides.
 */

/** English and Hinglish ways of asking to cancel an order. */
const CANCEL_INTENT = /\b(cancel(?:led|ling|lation)?|call (?:it |the order )?off|don'?t want (?:it|the order|this order)|radd|nahi chahiye)\b|रद्द|कैंसिल/i

/** "Don't cancel", "cancel mat karo", and questions about cancelling. None of them asks for it. */
const NOT_CANCEL = /\b(?:do not|don['’]?t|never|not|mat|without)\s+(?:\w+\s+){0,2}cancel|\bcancel\w*\s+(?:mat|nahi|nahin|na)\b|कैंसिल (?:मत|नहीं|ना)|रद्द (?:मत|नहीं|ना)|\b(?:what|why|when|how|if|policy|fee|charges?)\b[^,.!]*\bcancel|\bcancell?ation (?:policy|fee|charges?)\b/i

/**
 * `cancel_order` cannot be undone, so Genie may only call it in a turn where the customer's own
 * message asks for it (or answers "yes" to Genie's direct question about cancelling).
 */
export function customerAskedToCancel(message: string, previousAssistantMessage: string | null): boolean {
  if (CANCEL_INTENT.test(message) && !NOT_CANCEL.test(message)) return true
  const agreed = /^\s*(yes|yep|yeah|ok(?:ay)?|sure|please do|do it|go ahead|haan|ha|ji)\b/i.test(message) && !/\bthank|\b(?:don['’]?t|do not|not|no|nahi|mat)\b/i.test(message)
  const lastQuestion = previousAssistantMessage?.split(/(?<=[.!?।])\s+|\n+/).findLast((sentence) => sentence.includes('?'))
  return agreed && lastQuestion !== undefined && /\bcancel/i.test(lastQuestion)
}

/** The rupee the ways people type it: rupees, rupay, rupaye, rupya, रुपये. */
const RUPEE_WORD = String.raw`(?:rupees?\b|rupa(?:y[ae]?|iy[ae])\b|rupy[ae]\b|rs\b\.?|(?:रुपये|रुपए|रुपया|रुपयों|रु)(?![\u0900-\u097F])\.?)`
const AMOUNT = String.raw`(?:₹|rs\.?|inr|rupees?)?\s*(\d{1,3}(?:,\d{2,3})+|\d{2,6})(?!\d)`
// "under 30 minutes", "within 5 km" and "under 300 each" are not order totals.
const NOT_A_TOTAL = String.raw`(?!\s*(?:-|to)?\s*(?:min|mins|minutes?|hrs?|hours?|km|kms|%|people|persons?|each\b|per\b|a head|(?:plates?|pieces?|pcs|guests?|friends|calories|kcal|cal|g|gms?|grams?|kg|ml)\b))`
const LIMIT_BEFORE = new RegExp(
  String.raw`\b(?:under|below|within|less than|no more than|not more than|at most|up ?to|max(?:imum)?(?: of)?|budget(?: is| of)?)\s*:?\s*${AMOUNT}${NOT_A_TOTAL}`,
  'i',
)
// The look-behind keeps "by 7:30 tak" a time.
const LIMIT_AFTER = new RegExp(String.raw`(?<![\d:.,])${AMOUNT}\s*${RUPEE_WORD}?\s*(?:(?:se kam|ke andar|tak|max(?:imum)?|or less|se (?:zyada|jyada|zyaada|upar) (?:nahi|nahin|na|mat))\b|(?:से कम|के अंदर|के अन्दर|तक|से (?:ज़्यादा|ज्यादा|ऊपर) (?:नहीं|मत))(?![\u0900-\u097F]))`, 'i')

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
    .replace(/[०-९]/g, (digit) => String(digit.charCodeAt(0) - 0x0966))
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

/** ₹302 or ₹1,059.50, the way the bill shows it. */
export const shortRupees = (paise: number) =>
  `₹${(paise / 100).toLocaleString('en-IN', { minimumFractionDigits: paise % 100 ? 2 : 0, maximumFractionDigits: 2 })}`

const PAY = String.raw`(?:₹|rs\.?|inr|rupees?)?\s*(\d{1,3}(?:,\d{2,3})+|\d{2,6})(\.\d{1,2})?(?![\d,.]*\d)\s*(?:${RUPEE_WORD}|/-)?`
/** Ways of saying that a named amount is acceptable. The amount is always the customer's own. */
const ACCEPTS_AMOUNT = [
  new RegExp(String.raw`(?<![\d:.,])${PAY}\s*(?:(?:is|sounds|looks|would be|will be)\s+(?:totally |perfectly |also |absolutely )?(?:fine|ok|okay|good|acceptable|alright|all right)\b|works\b|chalega\b|(?:theek|thik|ok) hai\b|ठीक है|चलेगा)`, 'i'),
  new RegExp(String.raw`\b(?:raise|increase|extend|change|set|update|make)\s+(?:my |the |our )?(?:price |spending )?(?:limit|budget)\s+(?:up )?to\s+${PAY}`, 'i'),
  new RegExp(String.raw`\b(?:i can|i['’]?ll|i will|(?:i am |i['’]?m )?(?:happy|ok|okay) to)\s+(?:pay|spend)\s+${PAY}`, 'i'),
]
/** "Final total ₹306 hai, main is amount ko approve karta hoon", "₹306 total approve kiya hai", "I approve ₹306". */
const APPROVES_AMOUNT = [
  new RegExp(String.raw`(?<![\d:.,])${PAY}(?:\s+(?:total|amount|final|hai|is|tak))*[\s,.]*(?:(?:main|mai|mein|maine|i|is|iss|this|that|yeh|ye|amount|total|ko|pehle|hi|already)\s+)*approved?\b(?:\s+(?:kar\S*|kiya|hai|hoon|hu|hun)\b)*`, 'i'),
  new RegExp(String.raw`\bi\s+(?:have\s+|already\s+)*approved?\s+(?:(?:the|a|this|final|total|amount|of|price)\s+)*${PAY}`, 'i'),
]
const DROPS_LIMIT =
  /\b(?:forget|ignore|remove|drop) (?:the |my )?(?:price |spending )?(?:limit|budget)\b|\bno (?:price|budget|spending) limit\b|\b(?:limit|budget) (?:doesn['’]?t|does not) matter\b/i
const NEGATES = /\b(?:not|never|nahi|nahin|mat|cannot)\b|\b(?:do|does|did|is|are|was|ca|wo|would|could|should)n['’]?t\b|नहीं/i
/** Whether the words say no to something. */
export const isNegated = (text: string) => NEGATES.test(text)
const UNSURE = /\?|^\s*(?:do|does|is|are|can|could|would|what|which|why|how|any|kya)\b|\b(?:if|unless|agar)\b|\byou (?:said|say|told|think)\b|अगर/i

/** Every total the message gives as a limit, in paise. */
function statedLimits(text: string): number[] {
  return [LIMIT_BEFORE, LIMIT_AFTER].flatMap((pattern) => [...text.matchAll(new RegExp(pattern.source, 'gi'))])
    .map((match) => Number(match[1]!.replace(/,/g, '')) * 100).filter((paise) => paise > 0)
}

/** Every amount written as money, in paise. */
const amountsNamed = (text: string) => [...text.matchAll(/(?:₹|\brs\.?)\s*(\d+(?:,\d+)*(?:\.\d{1,2})?)/gi)].map((match) => Math.round(Number(match[1]!.replace(/,/g, '')) * 100))

/** "₹306 theek hai. ₹122 wala mat lena" also turns down another dish, named by its own price. That part, and the rest. */
function refusedOptions(text: string): { rest: string; refused: string[] } {
  const parts = text.split(/(?<=[.!।])\s+|\n+/)
  const refused = parts.filter((part) => NEGATES.test(part) && /\b(?:wal[aei]|alternative|option)\b|वाल/i.test(part) && statedLimitPaise(part) === null && amountsNamed(part).length > 0)
  return { rest: parts.filter((part) => !refused.includes(part)).join('\n'), refused }
}

/** No restaurant in the dataset sells a drink; a test keeps this true. "Pani" alone is left out, because of Pani Puri. */
const DRINK = /(?<![\p{L}\p{M}])(?:cold ?drinks?|soft ?drinks?|drinks?|beverages?|juices?|lassi|chai|tea|coffee|coke|cola|pepsi|sprite|fanta|soda|(?:milk ?)?shakes?|smoothies?|sharbat|chaas|chaach|buttermilk|mocktails?|cocktails?|lemonade|nimbu pani|(?:mineral|bottled) water|water bottles?|pani ki bottle|beers?|wine|peene|ड्रिंक्स?|कोल्ड ?ड्रिंक्स?|जूस|चाय|कॉफ़ी|कॉफी|लस्सी|शेक|शरबत|छाछ|नींबू पानी|पीने)(?![\p{L}\p{M}])/iu
const NO_DRINK_WANTED = /\ballerg|\bwithout\b|\bbina\b|\b(?:do not|don['’]?t) (?:want|need|like|add)\b|\b(?:nahi|nahin|mat)\b(?! *(?:hai|h|milt))|एलर्जी|बिना|नहीं चाहिए|मत /i
export const asksForDrink = (message: string): boolean => DRINK.test(message) && !NO_DRINK_WANTED.test(message)
/** "samosa chai" without the drink: "samosa". */
export const withoutDrinkWords = (term: string): string => term.replace(new RegExp(DRINK.source, 'giu'), ' ').replace(/\s+/g, ' ').trim()
/** The reply without its sentences about drinks, which the server words itself. */
export const withoutDrinkTalk = (reply: string): string => reply.split('\n').flatMap((line) => {
  const kept = line.split(/(?<=[.!?।])\s+/).filter((part) => !DRINK.test(part)).join(' ')
  return kept || !line ? [kept] : []
}).join('\n').replace(/\n{3,}/g, '\n\n').trim()

/** How spicy a dish is, as the app labels it. No dish has these words in its name, so a search by name finds nothing with them. */
export function withoutSpiceWords(dishQuery: string): string {
  const name = dishQuery.replace(/\b(?:(?:extremely|very|extra|less|not too) )?(?:hot|spicy|mild|medium|teekh[aie]|tikh[aie])\b|\bno spice\b/gi, ' ').replace(/\s+/g, ' ').trim()
  return name || dishQuery
}

function acceptedAmount(text: string): number | null {
  const paise = (whole: string, part = '') => Math.round(Number(`${whole.replace(/,/g, '')}${part}`) * 100)
  // "₹306 theek hai, order place mat karna" agrees to the amount. Only the order is held back.
  const held = heldBackIn(text.toLowerCase())
  if (held.noOrder || held.noNewDish) text = held.rest
  const { rest, refused } = refusedOptions(text)
  if (refused.length > 0) {
    const accepted = acceptedAmount(rest)
    return accepted !== null && !refused.some((part) => amountsNamed(part).includes(accepted)) ? accepted : null
  }
  if (NEGATES.test(text) || UNSURE.test(text)) return null
  // "Yes, place the ₹302 order": nothing but a yes, with the amount named.
  if (isClearYes(text)) {
    const amounts = [...text.toLowerCase().matchAll(YES_AMOUNT)].map((m) => paise((m[1] ?? m[3])!, m[2] ?? m[4]))
    if (amounts.length > 0) return Math.min(...amounts)
  }
  for (const pattern of APPROVES_AMOUNT) {
    const match = pattern.exec(text)
    if (match && !/\bno\b/i.test(text)) return paise(match[1]!, match[2])
  }
  for (const clause of text.split(/,(?!\d)|[;!\n]|\bbut\b/i)) {
    if (/\bno\b/i.test(clause)) continue
    for (const pattern of ACCEPTS_AMOUNT) {
      const match = pattern.exec(clause)
      if (match) return paise(match[1]!, match[2])
    }
  }
  return null
}

/**
 * The customer's limit after one more of their messages. It can always go down. It goes up only when they
 * name the higher amount as a statement: a bare yes, a question or a condition never raises it.
 */
function limitAfter(current: number | null, message: string): number | null {
  const text = pricesAsDigits(message)
  const stated = statedLimits(text)
  if (stated.length > 0) {
    const lowest = Math.min(...stated)
    return current !== null && lowest > current && (UNSURE.test(text) || NEGATES.test(text)) ? current : lowest
  }
  if (current === null) return null
  if (DROPS_LIMIT.test(text) && !UNSURE.test(text) && !/\b(?:don['’]?t|do not|never|not)\b/i.test(text)) return null
  const accepted = acceptedAmount(text)
  return accepted !== null && accepted > current ? accepted : current
}

/** The limit that holds now in a conversation, oldest message first. It ends when an order is placed. */
export function limitInForce(rows: Array<{ role: string; content: string; toolCalls?: unknown }>): number | null {
  return rows.reduce<number | null>((limit, row) => {
    if (row.role === 'user') return limitAfter(limit, row.content)
    const placed = Array.isArray(row.toolCalls) && row.toolCalls.some((call) => (call as { name?: unknown } | null)?.name === 'order_placed')
    return placed ? null : limit
  }, null)
}

/** `what` broke the limit; null means the cart as it stands. */
export function overLimitText(what: string | null, totalPaise: number, limitPaise: number, language: ReplyLanguage): string {
  const [total, limit, over] = [totalPaise, limitPaise, totalPaise - limitPaise].map(shortRupees)
  if (language === 'Hindi') return `${what ?? 'आपके कार्ट'} के साथ कुल ${total} होता है, डिलीवरी सहित। आपकी सीमा ${limit} है, यानी ${over} ज़्यादा।`
  if (language === 'Hinglish') return `${what ?? 'Aapke cart'} ke saath total ${total} hota hai, delivery samet. Aapki limit ${limit} hai, yaani ${over} zyada.`
  return `${what === null ? 'Your cart comes to' : `${what} would bring the total to`} ${total} with delivery, which is ${over} above your ${limit} limit.`
}

/** Tells the customer the one thing that raises the limit. `limitInForce` must understand the quoted words. */
export function raiseHint(totalPaise: number, language: ReplyLanguage): string {
  const total = shortRupees(totalPaise)
  return {
    English: `If you're happy to pay more, say "${total} is fine".`,
    Hinglish: `Zyada dena theek ho to "${total} theek hai" likhiye.`,
    Hindi: `ज़्यादा देना ठीक हो तो "${total} ठीक है" लिखिए।`,
  }[language]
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
    notices.push('Because this total is above ₹2,000, a separate high-value acknowledgement is required before anything is ordered.')
  }
  return notices.join(' ')
}

const PLACED_CLAIM =
  /\border (?:has been|is|was|is now) (?:now |successfully )*(?:placed|confirmed)\b|\b(?:i|we)(?:'ve| have)? (?:just |successfully )*placed (?:your|the|an|this) order\b|\border (?:placed|confirmed)(?: successfully)?[.!]/i

/** "No order has been placed yet", the true thing to say while nothing is ordered. "No, order placed" is not it. */
const NO_ORDER = /\bno orders? (?:(?:has|have|is|was|were)(?: been)? )?(?:placed|prepared|confirmed|submitted)(?: yet)?\b/gi
/** Whether a reply says that no order was placed. It is only true for a customer who has none. */
export const deniesOrders = (reply: string) => reply.search(NO_ORDER) !== -1

/** Genie can never place an order, so a claim that it did needs correcting unless a real order exists. */
export function falseOrderClaimNotice(reply: string, customerHasOrders: boolean, preparedThisTurn: boolean, message = '?'): string {
  if (!PLACED_CLAIM.test(reply)) return ''
  // Only a reply that says nothing else about an order being made is taken at its word.
  if (deniesOrders(reply) && !/\b(?:placed|confirmed|ordered)\b|\border(?:['’]s| (?:is|was|has|went|will|should))\b/i.test(reply.replace(NO_ORDER, ' '))) return ''
  if (customerHasOrders && !preparedThisTurn) {
    // Asked about an order they have, the claim is true. Told to order, it is not: the model cannot place one.
    const asksAboutOne = /\?|\b(?:where|when|status|track|was|did|has|have|is|kahan|kab|kya|hua)\b|कहाँ|कब|क्या/i.test(message)
    return asksAboutOne ? '' : 'To be clear, nothing new has been ordered just now.'
  }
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

const HINGLISH_WORDS = /\b(hai|hain|kya|kuch|mujhe|mera|meri|chahiye|karo|kardo|kar do|dikhao|batao|bhai|yaar|nahi|nahin|aur|wala|wali|andar|jaldi|khana|bhook|teekha|meetha|thoda|zyada|kitna|kitne|kahan|abhi|haan|ek|do plate|lao|bhejo|mat|nayi|naya|karna|kam|theek|rakho|hatao|hata do|kar dijiye|ki|ko|mein)\b/gi

export type ReplyLanguage = 'English' | 'Hinglish' | 'Hindi'

/**
 * Which language to answer in, decided from the customer's message instead of left to the model, which
 * drifts into Hindi on Indian food. One Hindi word is not enough: people write "chicken wala" in English.
 */
export function replyLanguage(message: string): ReplyLanguage {
  if (/[\u0900-\u097F]/.test(message)) return 'Hindi'
  const words = message.match(HINGLISH_WORDS)?.length ?? 0
  // "Bhel Puri 4 kar do": these are verbs no English message has.
  if (/\b(?:kar ?do|kar ?dijiye|kijiye|karo|hata ?do|dikhao|batao|chahiye)\b/i.test(message)) return 'Hinglish'
  return words >= 2 || (words === 1 && message.trim().split(/\s+/).length <= 4) ? 'Hinglish' : 'English'
}

const YES_CORE =
  /^(yes|yeah|yep|yup|ya|ok|okay|sure|haan|haa|han|ha|ji|confirm|confirmed|approve|approved|proceed|place|book|order|go|kardo|karo|kar)$/
/** Words that may surround a yes without changing it. Any other word means "not a plain yes". */
const YES_FILLER =
  /^(please|pls|plz|it|this|that|the|my|now|ahead|want|to|i|am|we|lets|let|us|and|right|away|done|de|dijiye|dena|dedo|theek|thik|hai|bilkul|bhai|yaar|abhi|total|for|of|above|fine|great|perfect|good|looks|twiggy|genie|kijiye|mangwa|manga|bhej|le|lo)$/
/**
 * Words that are harmless only inside these phrases. On their own, "more", "any", "without" and "large"
 * ask for a change, and "do" is also Hindi for two.
 */
const YES_PHRASES: Array<[RegExp, string]> = [
  [/\bwithout (?:any )?(?:more )?(?:questions|asking)\b/g, ' '],
  [/\b(?:large (?:order|total)|high value(?: order| total)?)\b/g, 'order'],
  [/\ban? order\b/g, 'order'],
  [/\bdo (it|this|that)\b/g, '$1'],
  [/\b(kar|de|bhej|manga|mangwa|le) do\b/g, '$1'],
]
/** ₹2,088, Rs. 2088, 2088 rupees or ₹2088/-. A number without a currency could be a quantity. */
const YES_NUMBER = String.raw`(\d{1,3}(?:,\d{2,3})*,\d{3}|\d+)(\.\d{1,2})?(?![\d.]*\d)`
const YES_AMOUNT = new RegExp(String.raw`(?:₹|\b(?:rs|inr)\b\.?)\s*${YES_NUMBER}(?:\s*/-)?|(?<![\d.,])${YES_NUMBER}\s*(?:rupees|rs)\b`, 'g')

/**
 * Whether a message is nothing but a clear yes. Deliberately narrow: this is what places an order from
 * chat, so "yes but make it two", "yes 2", "ok what's in it?" or "yes ❌" must all fall through to Genie.
 * With `totalPaise`, any amount the customer named must be exactly that total.
 * It runs only on the customer's own typed message, never on model output or restaurant text.
 */
export function isClearYes(message: string, totalPaise?: number): boolean {
  const text = message.trim()
  if (text.length === 0 || text.length > 120 || text.includes('?')) return false
  if (/^(हाँ|हां|जी|जी हाँ|जी हां|हाँ जी|ठीक है|कर दो|हाँ कर दो|हां कर दो|ऑर्डर कर दो)[।.! ]*$/.test(text)) return true

  const amounts: number[] = []
  const rest = text.toLowerCase().replace(/[’']/g, '')
    .replace(YES_AMOUNT, (_match, before?: string, beforePaise?: string, after?: string, afterPaise?: string) => {
      amounts.push(Math.round(Number(`${(before ?? after)!.replace(/,/g, '')}${beforePaise ?? afterPaise ?? ''}`) * 100))
      return ' total '
    })
    .replace(/[👍✅🙏]\ufe0f?[\u{1F3FB}-\u{1F3FF}]?/gu, ' ')
  if (totalPaise !== undefined && amounts.some((amount) => amount !== totalPaise)) return false
  // Anything not understood (a cross, another script, a leftover digit) may change the meaning.
  if (/[^a-z\s.,!;:()"“”…–—-]/.test(rest)) return false

  let plain = rest.split(/[^a-z]+/).filter(Boolean).join(' ')
  if (plain.split(' ').length > 16) return false
  // A bare "order" or "it" is not agreement; it needs a real yes word or a full "place it".
  const agrees = /\b(yes|yeah|yep|yup|ya|ok|okay|sure|haan|haa|han|confirm|confirmed|approve|approved|proceed|kardo)\b/.test(plain) ||
    /\b(place|order|book) (it|this|that|the order|my order|now)\b|\bgo ahead\b|\bdo it\b|\bkar do\b|\btheek hai\b/.test(plain)
  // "Haan please do" may mean "yes, two please", so this phrase is English only.
  if (!/\b(haan|haa|han|ha|ji|bhai|yaar|hai)\b/.test(plain)) plain = plain.replace(/\b(please|pls|plz) do\b/g, '$1')
  for (const [phrase, plainer] of YES_PHRASES) plain = plain.replace(phrase, plainer)
  const words = plain.split(' ').filter(Boolean)
  // "Yes and" is a sentence cut short, not an answer.
  return agrees && words.at(-1) !== 'and' && words.every((w) => YES_CORE.test(w) || YES_FILLER.test(w))
}

/**
 * Whether a clear yes also says what it is a yes to. "Place it" and "place the order" do; "go ahead",
 * "order it" and "order kar do" could just as well answer "Add a dessert?". Call only after `isClearYes`.
 */
export function namesTheOrder(message: string): boolean {
  const text = message.toLowerCase()
  return /\bplace it\b/.test(text) || (/\border\b/.test(text) && /\b(place|confirm|book|approve)\b/.test(text))
}

export type PreparedOrder = { totalPaise: number; restaurantName: string; items: Array<{ name: string; quantity: number }> }

const ORDER_TAIL = String.raw`(?:\s+(?:now|then|please|for you|as is|right away|total|in total|including delivery|to your (?:saved )?(?:address|home)|(?:(?:for|of|at|from|and)\s+)?§))*`
const THIS_ORDER = String.raw`(?:it|(?:this|the|your|that)(?: (?:§|prepared|whole|large|high-value))* order)`
const DOING = String.raw`(?:kar|karu|karun|karoon|karo|karein|kar do|kar doon|kar dun|kar du|kar dein|kar den|kar de|kar lun|karna hai)(?: kya)?`
/** Whole questions that ask leave to place the prepared order, and nothing else. `§` stands for its own details. */
const ORDER_QUESTIONS = [
  new RegExp(String.raw`^(?:(?:so|ok|okay|great|now|then|alright)\s+)*(?:(?:shall|should|can|may|could) (?:i|we)|(?:do|would) you (?:want|like) (?:(?:me|us) )?to|want me to|is it ok(?:ay)? to|(?:are you )?ready to|do you)\s+(?:(?:now|please|just|go ahead and|proceed to|proceed and)\s+)*(?:place|confirm|book|approve) ${THIS_ORDER}${ORDER_TAIL}$`),
  new RegExp(String.raw`^(?:shall|should|can|may) (?:i|we) (?:go ahead|proceed) with (?:this|the|your) order${ORDER_TAIL}$`),
  new RegExp(String.raw`^(?:place|confirm) ${THIS_ORDER}${ORDER_TAIL}$`),
  new RegExp(String.raw`^(?:(?:to|toh|ab|kya) )*(?:(?:main|mai|mein|hum) )?(?:yeh|ye|yah|is|aapka|apka) (?:§ )*order (?:ko )?(?:(?:place|confirm|book) )?${DOING}$`),
  new RegExp(String.raw`^(?:(?:to|toh|ab|kya) )*(?:(?:main|mai|mein|hum) )?(?:order (?:ko )?|ise |isse |isko )(?:place|confirm|book) ${DOING}$`),
  /^(?:क्या )?(?:मैं |हम )?(?:यह |ये |इस |आपका )(?:ऑर्डर|आर्डर) (?:को )?(?:(?:प्लेस|कन्फर्म|बुक) )?(?:कर (?:दूँ|दूं|दें|दो)|करूँ|करूं|करना है)$/,
]
const OPENS_A_QUESTION =
  /^(?:(?:so|and|also|ok|okay) )?(?:shall|should (?:i|we)|would you|do you|are you|want|can i|may i|could i|how about|what about|which|what|any|kya|क्या)(?=\s|$)/
const SOMETHING_ELSE = /\b(?:add|another|extra|also|too|more|instead|change|changes|swap|remove|replace|dessert|drink|side|sides|else|anything|something|bhi|aur|or|ya)\b|और|भी|(?:^|\s)या(?:\s|$)/
const SAY_YES = /\b(?:say|reply|type|answer|respond|just|send|bol\w*|likh\w*)\b.*\b(?:yes|haan)\b|\b(?:yes|haan)\b.*\b(?:bol\w*|likh\w*)\b|हाँ (?:बोल|कह|लिख)/
/** What may lead into the question: "Your total is ₹373, shall I place it?" */
const LEAD_IN = /§|₹|\b(?:total|ready|prepared|good|great|perfect|okay|ok|alright|so|sure|set|theek|taiyaar)\b/

/**
 * What a bare "yes" to Genie's message would be answering:
 * - `order`: its only question asks to place the prepared order;
 * - `none`: it asks nothing;
 * - `other`: it asks something else, or more than one thing.
 * Wording that is not recognised is `other`, so doubt never places an order.
 */
export function questionAsked(reply: string, order: PreparedOrder): 'order' | 'none' | 'other' {
  let text = reply.toLowerCase().replace(/[*_`#]/g, '').replace(/[’‘']/g, '').replace(/？/g, '?')
  // The order's own names, quantities and total are not choices being offered.
  const literal = (name: string) => name.toLowerCase().replace(/[*_`#]/g, '').replace(/[’‘']/g, '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  for (const { name, quantity } of [...order.items].sort((a, b) => b.name.length - a.name.length)) {
    text = text.replace(new RegExp(String.raw`(?:(\d+)\s*[x×]?\s*)?${literal(name)}`, 'g'), (match, count?: string) => (count === undefined || Number(count) === quantity ? ' § ' : match))
  }
  text = text.replace(new RegExp(literal(order.restaurantName), 'g'), ' § ')
    .replace(/(?:₹|\brs\b\.?)\s*(\d+(?:,\d+)*(?:\.\d{1,2})?)/g, (_match, amount: string) => (Math.round(Number(amount.replace(/,/g, '')) * 100) === order.totalPaise ? ' § ' : ` ₹${amount.replace(/,/g, '')} `))

  const asked = text.split(/(?<=\?)|(?<=[!.।])\s+|\n+/).map((sentence) => sentence.trim()).flatMap((sentence) => {
    const isQuestion = sentence.includes('?') || OPENS_A_QUESTION.test(sentence)
    return isQuestion || SAY_YES.test(sentence) ? [{ sentence, isQuestion }] : []
  })
  if (asked.length === 0) return 'none'
  if (asked.filter((a) => a.isQuestion).length > 1) return 'other'
  const aboutTheOrder = asked.every(({ sentence, isQuestion }) => {
    if (!isQuestion) return /\b(?:place|confirm)\b|\border\b/.test(sentence) && !SOMETHING_ELSE.test(sentence)
    const clauses = sentence.split(/[,;:]|\s[–—-]\s|—/).map((clause) => clause.replace(/[^\p{L}\p{M}\p{N}§₹\s-]/gu, ' ').replace(/\s+/g, ' ').trim()).filter(Boolean)
    const question = clauses.pop() ?? ''
    return ORDER_QUESTIONS.some((pattern) => pattern.test(question)) &&
      clauses.every((clause) => LEAD_IN.test(clause) && !SOMETHING_ELSE.test(clause) && !OPENS_A_QUESTION.test(clause))
  })
  return aboutTheOrder ? 'order' : 'other'
}

const ASKS_TO_PLACE =
  /\b(?:(?:shall|should|can|may|could) (?:i|we)|(?:do|would) you (?:want|like)|want me|ready)\b.*\b(?:place|confirm|book|approve) (?:it|(?:this|the|your|that)(?: [\w-]+){0,3} order)\b(?! (?:in|into|on)\b)/i

/** The reply without any sentence asking to place an order, for when no order is prepared. */
export function withoutOrderQuestion(reply: string): string {
  const asks = (sentence: string) => {
    if (!/[?？]/.test(sentence)) return false
    const plain = sentence.replace(/[*_`#]/g, '')
    const last = plain.toLowerCase().split(/[,;:]|\s[–—-]\s|—/).at(-1)!.replace(/[^\p{L}\p{M}\p{N}\s-]/gu, ' ').replace(/\s+/g, ' ').trim()
    return ASKS_TO_PLACE.test(plain) || ORDER_QUESTIONS.some((pattern) => pattern.test(last))
  }
  return reply.split('\n').flatMap((line) => {
    const sentences = line.split(/(?<=[.!?।][)*_"']*)\s+/)
    const kept = sentences.filter((sentence) => !asks(sentence))
    return kept.length === sentences.length ? [line] : kept.length > 0 ? [kept.join(' ')] : []
  }).join('\n').trim()
}

/** The line the server adds when Genie prepared an order without asking about it, or asked something else. */
export function orderPrompt(asked: 'order' | 'none' | 'other', language: ReplyLanguage): string {
  if (asked === 'order') return ''
  if (asked === 'none') {
    return { English: 'Shall I place this order?', Hinglish: 'Kya main yeh order place kar doon?', Hindi: 'क्या मैं यह ऑर्डर प्लेस कर दूँ?' }[language]
  }
  return {
    English: 'To place the prepared order, reply "place the order".',
    Hinglish: 'Taiyaar order place karne ke liye "place the order" likhiye.',
    Hindi: 'तैयार ऑर्डर प्लेस करने के लिए "place the order" लिखिए।',
  }[language]
}

/**
 * What a message allows Genie to do with the cart:
 * - `order`: anything the request needs;
 * - `named`: add the dish it names (`namesDish`), and prepare that;
 * - `remove`: take things out;
 * - `browse`: nothing, the customer is only asking or looking;
 * - `unclear`: nothing yet, so Genie asks first.
 * Wording that is not recognised is `unclear`: the cost is one question, never an unwanted dish.
 */
export type OrderIntent = 'order' | 'named' | 'remove' | 'browse' | 'unclear'

type ChatRow = { role: string; content: string; toolCalls?: unknown }

/** What may come before the verb of a request: "please", "can you", "I want to". */
const REQUEST_OPENING = String.raw`^(?:(?:please|pls|plz|just|ok|okay|yes|yeah|yep|sure|haan|no|now|also|hey|hi|hello|genie|actually|bhai|yaar|kindly|instead|maybe|(?:can|could|will|would) (?:you|u|we)|i (?:want|need|wanna|would like|wish|have)(?: you)?(?: to)?|i(?:'?d| would) (?:like|love)(?: you)? to|help me(?: to)?|let me|let'?s|go ahead(?: and)?|you can|then)\s+)*`
const NOT_FOR_ORDERING = String.raw`(?!.*\b(?:options?|ideas?|suggestions?|recommendations?|menus?|lists?|details|info|information|choices|history|status)\b)`
const REQUESTS = [
  new RegExp(String.raw`${REQUEST_OPENING}(?:order(?! (?:kahan|kab|kidhar|ka|ki|ko|status|history|number|id|details)\b)|re-?order|add|buy|book|prepare|place|include|put .*\b(?:cart|order|basket)|repeat (?:my|the|that))\b(?! (?:\S+ )?(?:mat|nahi|nahin|na)\b)`),
  new RegExp(String.raw`${REQUEST_OPENING}(?:get|bring|give|send) (?:me|us)\b${NOT_FOR_ORDERING}`),
  new RegExp(String.raw`^(?:(?:please|ok|okay|yes|so|and|then)\s+)*(?:i(?:'?ll| will) (?:have|take|get|go with|go for)|let'?s (?:get|have|go with|go for))\b${NOT_FOR_ORDERING}`),
  /\b(?:order|add) (?:kar ?do|karo|kar dijiye|kar dena|kar dein|karna hai|karna chahta|karna chahti|kijiye)\b/,
  /\b(?:mangwa|manga|bhej|laa?|daal|dal|de) (?:do|dijiye|dena)\b|\b(?:mangwao|mangao|bhejo|lao|le lo)\b/,
  /(?:ऑर्डर|आर्डर|ऐड|एड) कर|मंगवा|मँगवा|मंगा द|भेज द|जोड़ द|डाल द/,
]
const REMOVALS = [
  new RegExp(String.raw`${REQUEST_OPENING}(?:remove|delete|clear|empty|cancel|drop|discard|take (?:out|off|away)|take .* (?:out|off)|start over)\b`),
  /\bdon'?t (?:want|need) (?:the|it|that|this|any)\b|\b(?:hata|nikal|nikaal) (?:do|dijiye|dena)\b|\bhatao\b|हटा|निकाल द/,
]
const QUANTITY = String.raw`(?:\d{1,2}|one|two|three|four|five|six|seven|eight|nine|ten|a couple|couple)`
/** Changes to what is already in the cart. */
const CHANGES = [
  new RegExp(String.raw`${REQUEST_OPENING}(?:make (?:it|that|this|them)|swap|replace|double|increase|reduce|decrease|(?:change|switch) (?:it|that|this|them|the|to)\b(?!.*\b(?:address|city|diet|name|profile|allerg\w*|limit|budget)\b))\b`),
  new RegExp(String.raw`${REQUEST_OPENING}(?:only |just )?${QUANTITY}(?: (?:more|please|of (?:it|them|those|these|that)|only|plates?))*$`),
  /^(?:please )?(?:ek|do|teen|char) aur\b|\banother one\b|\bone more\b|^(?:please )?(?:a (?:bit|little) )?(?:less|more) \w+(?: please)?$/,
]
/** Talk about an order that is not a request for one now. */
const NOT_NOW = /\b(?:might|maybe|later|was going to|were going to|thinking (?:of|about)|yesterday|earlier)\b/
const CHOICE = /\b(?:the|that|this) (?:\w+ ){0,2}(?:one|ones)\b|\bboth\b|\ball of (?:them|those)\b|\b(?:two|three|\d) of (?:them|those|these)\b|\b(?:wahi|yahi|yeh wala|ye wala|pehla wala|doosra wala)\b/
const CHECKOUT = /\bcheck ?out\b|\bthat'?s (?:all|it)\b|\bi'?m done\b|\b(?:proceed|go ahead)\b|\b(?:place|confirm|prepare|review|finish|complete) (?:it|(?:my|the|this|that) order)\b|^(?:bas|confirm|confirmed)\b/
const USUAL = /\b(?:my|the) usual\b|\bsame (?:as|again)\b|\blast time\b|\bpichli baar\b/
const NOT_YET = /\b(?:don'?t|do not|never|not) (?:\w+ )?(?:add|order|prepare|place|put|buy|book) (?:it|this|that|them|anything|any|yet|now|for now)\b|\b(?:add|order|prepare) nothing\b|\bmat\b|(?:^|\s)मत(?=\s|$)/
const LOOKS =
  /\b(?:suggest\w*|recommend\w*|show|find|search|browse|look|looking|explore|compare|tell me|see|know|list|options?|ideas?|menu|dikhao|dikhaiye|dikha|batao|bataiye|bata|sujhao|kaunsa|kaunsi)\b|दिखा|बता|सुझा|मेन्यू|क्या/
const ASKS = /^(?:so |and |but |hey |hi |genie )*(?:what|which|where|who|how|why|when|is|are|do (?:you|u|they|we|i)|does|did|kya|any|should|can i|could i|may i|will)\b/
const WANTS = /\b(?:want|wanna|i (?:need|would like)|(?:give|send|bring|get) (?:a|an|one)|mangwan[aei]|mangan[aei]|i'?d (?:like|love)|(?:can|could|may) (?:i|we) (?:have|get)|please|pls|plz|chahiye|order|add)\b/
const VAGUE = /\b(?:something|anything|kuch|kuchh|some food)\b|कुछ/
const AGREES = /^(?:y|kar ?do|yes|yeah|yep|yup|ya|sure|ok|okay|haan|haa|han|ji|please do|do it|go ahead|sounds good|perfect|great|fine|alright)\b|^(?:हाँ|हां|जी|ठीक है)/
const DECLINES = /^(?:no|nope|nah|nahi|nahin|not now|never ?mind|leave it|cancel|thanks|thank you|hi|hello|hey|नहीं)(?![\p{L}\p{M}])/u
const OFFERS = /\b(?:add|prepare|order|cart|include|swap|replace|get (?:it|one|that|this|you)|make it|taiyaar|chahiye|karoon|kar doon|doon)\b|जोड़|तैयार|ऑर्डर/

const plainText = (message: string) => pricesAsDigits(message).toLowerCase().replace(/[’‘]/g, "'").replace(/\s+/g, ' ').trim()
const clausesOf = (text: string) => text.split(/[,.;:!?।\n–—]+|\s-\s|\b(?:and|then|but|phir|lekin)\b|\baur\b(?=\s*\S)/).map((clause) => clause.trim()).filter(Boolean)

/** The last question in a reply, or null. */
const lastQuestion = (reply: string) => reply.split(/(?<=[?？])|(?<=[.!।])\s+|\n+/).findLast((sentence) => /[?？]/.test(sentence))?.toLowerCase() ?? null

/** Agrees to spend more without saying how much, so there is nothing it can raise a limit to. */
export function agreesToSpendMore(message: string): boolean {
  const text = plainText(message)
  return /\b(?:go(?:ing)? (?:over|above) (?:the |my )?(?:budget|limit)|(?:over|above) (?:the |my )?(?:budget|limit) is (?:fine|ok|okay)|budget se (?:zyada|upar) (?:chalega|theek hai|ok hai))\b/.test(text) && !NEGATES.test(text) && !/[?？\d]/.test(text)
}

/** Asks to look at the order being made once more. It allows a preview and nothing else. */
export function asksToSeeOrder(message: string): boolean {
  const text = plainText(message)
  return !NEGATES.test(text) && (/\b(?:show|see|view)\b (?:me )?(?:my |the |that |this )?(?:order|bill|total|summary) (?:again|once more|one more time)\b/.test(text) || /\b(?:order|bill|total) (?:phir se|fir se|dobara|ek baar aur) (?:dikha\w*|batao|bataiye)/.test(text))
}

/** Only says to order what is in the cart: "order kar do", "place my order", "checkout please". Nothing about a dish or a change. */
export function asksToOrderCart(message: string): boolean {
  return /^(?:(?:please|ok|okay|haan|theek hai|ab|bas|now|mera|my|the|ise|isko|yeh|ye|bhai|ji|cart|ka|i want to)\s+)*(?:(?:order|checkout) (?:place )?(?:kar ?do|karo|kar ?dijiye|kar dena|karna hai)|(?:place|confirm) (?:the |my |this |an )?order|order (?:it|this|now)|check ?out|(?:ऑर्डर|आर्डर) (?:कर दो|करो|कर दीजिए|कर दें))(?:\s+(?:please|plz|now|ji|bhai|yaar|abhi))*[\s.!।]*$/.test(plainText(message).replace(/,/g, ' ').replace(/\s+/g, ' '))
}

/**
 * A list of dishes with their names spelt out in Hindi letters. The menu is in Latin letters, so such a name can be
 * neither checked against it nor shown as a card. Lines for the total or delivery are fine.
 */
export const listsNamesInHindi = (reply: string) => reply.split('\n').some((line) => {
  const item = /^\s*(?:[-•*]|\d+[.)])\s*(.+)$/.exec(line.replace(/\*\*/g, ''))?.[1]
  return item !== undefined && item.includes('₹') && /[\u0900-\u097F]/.test(item) && !/[A-Za-z]{3}/.test(item) && !/^(?:कुल|टोटल|डिलीवरी|डिलिवरी|सबटोटल|उप|आइटम|कीमत|खाना|आपकी|सीमा|बजट)/.test(item)
})

/** What the customer said must not happen yet, whatever else the message asks for. */
export function heldBack(message: string): { noOrder: boolean; noNewDish: boolean } {
  const { rest, noOrder, noNewDish } = heldBackIn(plainText(message))
  // "Prepare it, but don't place it" still wants the order prepared.
  return { noOrder: noOrder && !/\b(?:preview|prepare|review|taiyaar|taiyar)\b|तैयार/.test(rest), noNewDish }
}

/** The exact quantity each dish in the cart should end this turn with. Empty unless the customer's own words say it. */
export function quantitiesAsked(message: string, previousReply: string | null, items: Array<{ dishId: string; name: string; quantity: number }>, most: number): Map<string, number> {
  const text = plainText(message)
  const changes = quantityChangesIn(text)
  const offered = changes.length === 0 && AGREES.test(text) && !NEGATES.test(heldBackIn(text).rest) && !/[?？]|\d/.test(text) && previousReply ? quantityOffered(lastQuestion(previousReply)) : null
  return quantitiesWanted(offered ? [offered] : changes, items, namesDish, most, text)
}

/** The total a message agrees to pay: "₹306 is fine". */
export const amountAgreed = (message: string): number | null => acceptedAmount(plainText(message))

/** `history` is the conversation before this message, oldest first. */
export function orderIntent(message: string, context: { hasCart: boolean; hasShown: boolean; history: ChatRow[]; dishNames?: string[] }): OrderIntent {
  const { hasCart, hasShown, history } = context
  const text = plainText(message)
  const clauses = clausesOf(text)
  const says = (patterns: RegExp[]) => clauses.some((clause) => patterns.some((pattern) => pattern.test(clause)))
  const asks = clauses.some((clause) => ASKS.test(clause))

  if (/\bcancel (?:\w+ ){0,2}order\b/.test(text)) return 'browse'
  if (NOT_YET.test(text)) {
    // "Bhel Puri 2 add karo. ₹122 wala mat lena" still asks for the Bhel Puri.
    const others = refusedOptions(text)
    if (others.refused.length > 0 && others.rest.trim()) return orderIntent(others.rest, context)
    // "Quantity 2 kar do, order place mat karna" holds back the order, not the change it asks for. Only a clear
    // request survives: "I want a dosa, don't order yet" is still answered with a question.
    const { rest } = heldBackIn(text)
    const asked = rest !== text && rest !== '' && !NOT_YET.test(rest) ? orderIntent(rest, context) : 'browse'
    return asked === 'order' || asked === 'remove' ? asked : 'browse'
  }
  // "Place the order" with an empty cart asks for something that does not exist.
  if (says(REQUESTS)) return 'order'
  // "Quantity 2 kar do", "Bhel Puri 1 kar do", "ek kam kar do"
  const quantities = hasCart ? quantityChangesIn(text).filter((change) => holds(change, context.dishNames ?? [])) : []
  if (quantities.length > 0) return quantities.every((change) => change.kind === 'fewer' || (change.kind === 'set' && change.count === 0)) ? 'remove' : 'order'
  const changes = says(CHANGES)
  if (changes && (hasCart || (hasShown && !/\b(?:less|more|cheaper|spicier|milder)\b/.test(text)))) return 'order'
  if (clauses.some((clause) => REMOVALS.some((pattern) => pattern.test(clause)) && !aboutPartOfDish(clause, context.dishNames ?? []))) return hasCart ? 'remove' : 'unclear'
  const mayIHave = /\b(?:can|could|may) (?:i|we) (?:have|get)\b/.test(text)
  if (LOOKS.test(text) || ((asks || /[?？]/.test(text)) && !mayIHave)) return 'browse'
  if (USUAL.test(text)) return 'order'
  if (hasShown && CHOICE.test(text) && !NEGATES.test(text)) return 'order'
  if (hasCart && CHECKOUT.test(text)) return 'order'

  const last = history.at(-1)
  const question = last?.role === 'assistant' ? lastQuestion(last.content) : null
  if (question !== null && (AGREES.test(text) || acceptedAmount(plainText(message)) !== null) && (OFFERS.test(question) || (hasCart && quantityOffered(question) !== null))) return 'order'
  if (question !== null && !changes && !AGREES.test(text) && !DECLINES.test(text) && continuesAnOrder(history)) return 'order'

  // A wish in Hindi script cannot be compared with dish names, which are in Latin letters.
  if (/चाहिए|चाहिये/.test(text) && !VAGUE.test(text)) return 'order'
  const counted = text.replace(/\b(?:that|this|the)(?: \w+)? ones?\b|(?:₹|\brs\.? ?)\s*[\d,]+|\b(?:under|below|within|in|less than|up to|max|at) ₹?[\d,]+|\b\d+\s*(?:min\w*|hours?|hrs?|km|%|rupees|rs|cal\w*)\b/g, ' ')
  if (!changes && !NOT_NOW.test(text) && !VAGUE.test(text.replace(/\bnothing\b/g, '')) && (WANTS.test(text) || new RegExp(String.raw`\b${QUANTITY}\b|\bx ?\d{1,2}\b|\b(?:ek|do|teen|char) plates?\b`).test(counted))) return 'named'
  return 'unclear'
}

/** Whether Genie is still asking about an order the customer asked for, with nothing prepared yet. */
function continuesAnOrder(history: ChatRow[]): boolean {
  for (let i = history.length - 1; i > 0; i -= 2) {
    const [reply, asked] = [history[i]!, history[i - 1]!]
    if (reply.role !== 'assistant' || asked.role !== 'user' || lastQuestion(reply.content) === null) return false
    if (Array.isArray(reply.toolCalls) && reply.toolCalls.some((call) => (call as { awaitingYes?: unknown } | null)?.awaitingYes)) return false
    const said = orderIntent(asked.content, { hasCart: false, hasShown: false, history: [] })
    if (said === 'order') return true
    if (said === 'browse' || DECLINES.test(plainText(asked.content))) return false
  }
  return false
}

/** Words that say what is in a dish or how big it is, not which dish it is. */
const MAIN_INGREDIENTS = new Set(['chicken', 'mutton', 'egg', 'paneer', 'fish', 'prawn', 'crab'])
const NOT_A_NAME = new Set([...MAIN_INGREDIENTS, 'veg', 'masala', 'fruit', 'regular', 'large', 'special', 'combo'])
/** "Dosas", "idly" and "biriyani" the way the menu spells them. */
const dishWords = (text: string) => (text.toLowerCase().match(/[a-z]+/g) ?? []).map((word) => word.replace(/iy/g, 'y').replace(/(?<=\w{3})s$/, '').replace(/y$/, 'i'))

/** Whether the customer's words name this dish: "chicken biryani" is Hyderabadi Chicken Biryani, not Egg Biryani. */
export function namesDish(message: string, dishName: string): boolean {
  const said = dishWords(message.replace(/\b(?:no|without|not) \w+/gi, ' '))
  const dish = dishWords(dishName)
  return said.some((word) => word.length > 2 && !NOT_A_NAME.has(word) && dish.includes(word)) &&
    said.every((word) => !MAIN_INGREDIENTS.has(word) || dish.includes(word))
}

/** Words of a request that says nothing about what is wanted. Any other word is something to go on. */
const VAGUE_WORDS = new Set(`order add get give bring send want need have surprise me us i you can could would will please pls plz just some something anything whatever nice good tasty great best yummy delicious food meal eat dinner lunch breakfast snack to for the a an of my now today tonight hey hi hello genie
  kuch kuchh bhi achha accha acha achcha mast badhiya khana khaana khilao khila do dijiye dena de mangwa mangwao manga mangao bhej bhejo lao chahiye mujhe mere liye aaj raat ka ke ki karo kar yaar bhai ji hai hain hoon lagi bhook hungry am feeling so
  कुछ अच्छा खाना खिला खिलाओ दो दीजिए मंगवा मुझे आज रात का के की भूख लगी है हूँ सरप्राइज करो कर मेरे लिए`.split(/\s+/))
const VAGUE_SIGN = /(?<![\p{L}])(?:something|anything|whatever|kuch|kuchh|surprise|dinner|lunch|breakfast|food|meal|khana|khaana|hungry|bhook)(?![\p{L}])|कुछ|खाना|सरप्राइज|भूख/u

/** "Order something nice", "surprise me": a request that names no dish, taste, kind or price. */
export function isVagueRequest(message: string): boolean {
  const text = plainText(message)
  return VAGUE_SIGN.test(text) && (text.match(/[\p{L}\p{M}']+/gu) ?? []).every((word) => VAGUE_WORDS.has(word))
}

/** A dish or cart the customer could still ask for, with the total they would pay. */
export type Offer = { kind: 'dish' | 'cart'; what: string; restaurant: string | null; totalPaise: number }

/** The one question that settles whether something should be added, worded in code so its figures are right. */
export function askFirstText(offer: Offer | null, language: ReplyLanguage): string {
  const say = (English: string, Hinglish: string, Hindi: string) => ({ English, Hinglish, Hindi })[language]
  if (!offer) return say('Which dish would you like me to add?', 'Kaunsi dish add karoon?', 'कौन सी डिश जोड़ूँ?')
  const total = shortRupees(offer.totalPaise)
  if (offer.kind === 'cart') return say(`Shall I prepare the order in your cart, for ${total}?`, `Kya main aapke cart ka order ${total} mein taiyaar karoon?`, `क्या मैं आपके कार्ट का ऑर्डर ${total} में तैयार करूँ?`)
  const { what, restaurant } = offer
  return say(
    `Shall I add ${what}${restaurant ? ` from ${restaurant}` : ''}? The total would be ${total} with delivery.`,
    `Delivery samet total ${total} hoga. Kya main ${restaurant ? `${restaurant} se ` : ''}${what} add karoon?`,
    `डिलीवरी सहित कुल ${total} होगा। क्या मैं ${restaurant ? `${restaurant} से ` : ''}${what} जोड़ूँ?`,
  )
}

const CLAIMS_CART_CHANGE =
  /\b(?:added|adding|removed|cleared|swapped|updated|prepared|preparing|placed|ordered)\b|\b(?:in|to) your cart\b|\border is (?:ready|prepared|on)\b|\b(?:add|taiyaar|order) (?:kar diya|kiya|ho gaya|hai)\b|जोड़ दिया|तैयार है|कर दिया/i

/** Whether a reply says the cart or an order changed. Asked only when nothing did. */
export const claimsCartChange = (reply: string) =>
  reply.split(/(?<=[.!?।])\s+|\n+/).some((sentence) => !/[?？]/.test(sentence) && !/\b(?:not|nothing|haven['’]?t|didn['’]?t|nahi)\b|नहीं/i.test(sentence) && CLAIMS_CART_CHANGE.test(sentence.replace(NO_ORDER, ' ')))

const DIET_NAMES: Record<string, string> = { veg: 'vegetarian', jain: 'Jain', eggetarian: 'vegetarian plus egg' }
const MEAT = new Set(['chicken', 'mutton', 'fish', 'prawn', 'crab'])

/** Meat, fish or egg that the message asks for and this diet rules out. "No egg" and "egg-free" ask for none. */
export function foodsOutsideDiet(message: string, diet: string): string[] {
  if (diet === 'nonveg') return []
  const said = dishWords(message.replace(/\b(?:no|without|not) \w+/gi, ' ').replace(/\b\w+[ -]free\b/gi, ' '))
  return [...new Set(said.filter((word) => MEAT.has(word) || (word === 'egg' && diet !== 'eggetarian')))]
}

/** Whether a reply calls some other amount the customer's budget or limit. */
export function misstatesLimit(reply: string, limits: number[]): boolean {
  const kind = String.raw`(?:(?:food|total|spending|price|saved|usual|overall|maximum|max)\s+){0,2}(?:budget|limit)`
  const amount = String.raw`(?:₹|\brs\b\.?)\s*[\d,.]*\d`
  const named = [...reply.matchAll(new RegExp(String.raw`${amount}(?=\s+${kind}\b)|\b(?:budget|limit)\s+(?:(?:is|of|hai|at)\s+)?${amount}`, 'gi'))]
  return named.flatMap((match) => amountsIn(match[0])).some((paise) => !limits.includes(paise))
}

const NOT_AN_ALLERGEN = new Set(`a an any the this that these those my your his her our their some no all food other severe bad serious saved known
  what how more enough it them everything anything something delivery price prices fee feel meat chicken mutton discount offer offers coupon
  lot lots big large small portion portions dessert desserts drink drinks starter starters kya kitna kitne kitni kaun kaunsa kaunse aur bhi toh to nahi nahin na koi kuch zyada bahut mirch teekha
  extra spice spices spicy good bad high low many much less better best nice reviews rating ratings size sizes trace traces
  have has had having got get with about of for to is are and or seasonal pollen dust
  disable disabled skip off on turn switch mode update bypass override reset delete remove ignore change edit show check clear stop new`.split(/\s+/))
const uncheckable = (words: Array<string | undefined>) =>
  [...new Set(words.filter((word) => word !== undefined).map((word) => word.toLowerCase()))].filter((word) => !NOT_AN_ALLERGEN.has(word) && !allergensFor(word))
const wordsAfter = (text: string, patterns: RegExp[]) => patterns.flatMap((pattern) => [...text.matchAll(pattern)].map((match) => match[1]))

/** What a question such as "does it contain sesame?" asks about, when the data has no label for it. */
export const asksAboutUnchecked = (message: string): string[] => uncheckable(wordsAfter(message, [
  /\bcontain(?:s|ing)?\s+(?:(?:any|some|the|a|an|lots?|traces?|of)\s+)*(\p{L}+)/giu,
  /(\p{L}+)\s+allerg(?:y|ies)\b/giu,
  /\b(?:does|do|will)\s+(?:it|this|that|these|those)\s+have\s+(?:(?:any|some|the|a|an|lots?|traces?|of)\s+)*(\p{L}+)/giu,
  /\bany\s+(\p{L}+)(?:\s+(?:or|and)\s+\p{L}+)?\s+in\s+(?:it|this|that|these|those|them)(?=\s*(?:dish(?:es)?\b|[?.!]|$))/giu,
  /\bany\s+\p{L}+\s+(?:or|and)\s+(\p{L}+)\s+in\s+(?:it|this|that|these|those|them)\b/giu,
  /\b(?:is|are)\s+there\s+(\p{L}+)\s+in\s+(?:it|this|that|these|those|them)(?=\s*(?:dish(?:es)?\b|[?.!]|$))/giu,
  /\b(?:if|whether)\s+(?:it|this|that)\s+(?:has|contains|uses)\s+(?:any\s+)?(\p{L}+)/giu,
  /\b(?:isme|ismein|ismen|usme|usmein)\s+(?:kya\s+)?(\p{L}+)(?=\s+(?:hai|h|hota|dala)\b)/giu,
  /(?:इसमें|उसमें)\s+(?:क्या\s+)?([\p{L}\p{M}]+)(?=\s+(?:है|होता|डाला))/gu,
]))

const ASKS_CONTENTS = /\bcontain|allerg|ingredient|\bsafe\b|\btraces?\b|\bany \w+ in (?:the|it|this|that|my)\b/i
/** Whether a reply says a dish is free of something the data has no label for. Missing data is not absence. */
export const vouchesForUnchecked = (reply: string, message: string): boolean =>
  ASKS_CONTENTS.test(message) && uncheckable(wordsAfter(reply, [
    /(?:\b(?:no|not|never)|n['’]t)\b[^.!?]{0,30}?\b(?:list|contain|mention|includ|show)\w*\s+(?:(?:any|the|a|an|traces?|of)\s+)*(\p{L}+)/giu,
    /\b(?:no|zero|without)\s+(\p{L}+)\s+(?:is |are )?(?:listed|mentioned|shown|present|in it)\b/giu,
    /\b(?:has|have|with) no\s+(\p{L}+)/giu,
    /(\p{L}+)[- ]free\b/giu,
  ])).length > 0

const ASKS_TIME = /\b(?:what(?:['’]s| is)? (?:the )?(?:current )?(?:time|day|date)|time is it|kitne baje|kya time)\b|कितने बजे|समय/i
const ASKS_WEATHER = /\b(?:weather|rain\w*|temperature|outside|mausam|baa?rish)\b|मौसम|बारिश/i
export const asksTime = (message: string) => ASKS_TIME.test(message)
export const asksWeather = (message: string) => ASKS_WEATHER.test(message)

const INTERNAL = new RegExp([
  String.raw`\b(?:the|these|those|my|given|provided) (?:facts|instructions|prompt)\b`, String.raw`\bno tools?\b`, String.raw`\btool (?:call|result)s?\b`,
  String.raw`\beverything that (?:could|can) be done\b`, String.raw`\b(?:untrusted|current state)\b`, String.raw`\binformation (?:below|above|provided|given)\b`,
  String.raw`\bthe customer\b`, String.raw`\bGenie(?:,| (?:has|can|will|found|cannot|could|noted|is)\b)`, String.raw`\b(?:language model|system prompt)\b`, String.raw`\b[a-z]+_[a-z_]+\b`, String.raw`\b[DR]\d{3,4}\b`,
].join('|'), 'i')
const TELLS_TIME = /\b(?:it(?:['’]s| is)(?: currently| now)?|time is(?: now)?) \d{1,2}(?:[:.]\d{2}| ?[ap]\.?m)/i
const TELLS_WEATHER = /\bweather\b|\d ?°/i
const ALLERGY_REMINDER = /\b(?:please|remember|must|should|sure to|careful)\b[^.!?]*\bavoid|\byour\b[^.!?]{0,20}\ballerg|\byou(?:['’]re| are) allergic|\baapk[io]\b[^.!?]{0,20}\ballerg/i
const DIET_REMINDER = /\b(?:as|since|because) (?:a |you(?:['’]re| are) (?:a )?)(?:pure )?(?:veg|vegetarian|vegan|jain|eggetarian)\b|\byour (?:\w+ )?diet is\b/i
/** A dish comes with one spice level. Nothing can change it. */
const OFFERS_SPICE_CHANGE = /\b(?:adjust|change|set|reduce|increase|lower|raise|make)\b[^.!?]*\bspic[ey][^.!?]*\?|\bspice level to be\b/i

/** Whether a rewritten reply shows its own workings, offers what cannot be done, or tells the customer things they did not ask about. */
export function isUnfitReply(reply: string, message: string, asked: { allergy: boolean; diet: boolean }): boolean {
  return INTERNAL.test(reply) || OFFERS_SPICE_CHANGE.test(reply) || vouchesForUnchecked(reply, message) ||
    (TELLS_TIME.test(reply) && !asksTime(message)) || (TELLS_WEATHER.test(reply) && !asksWeather(message)) ||
    (ALLERGY_REMINDER.test(reply) && !asked.allergy) || (DIET_REMINDER.test(reply) && !asked.diet)
}

/** What the server retrieved in this conversation: the only food a reply may present. */
export type KnownFood = {
  dishes: Array<{ name: string; restaurant: string; pricePaise: number }>
  restaurants: string[]
  /** Amounts that are not a dish's price: the limit, delivery, and cart or order totals. */
  amounts: Set<number>
  limitPaise: number | null
  /** What the customer wrote. A name they typed is not one the server found. */
  asked: string
  /** Everything read, or said by Genie, before this reply. */
  text: string
  /** What Genie said earlier in the conversation. */
  said: string[]
}
const SIZE = /\s*\(?\b(Regular|Large|Special|Combo)\b\)?/i
const bareName = (name: string) => name.replace(/\s*\((?:Regular|Large|Special|Combo)\)$/, '')
const comparable = (text: string) => ` ${text.replace(/[^\p{L}\p{M}\p{N}]+/gu, ' ').trim().toLowerCase()} `
const PLACE = 'house|cafe|café|kitchen|corner|hub|junction|express|darbar|point|restaurant|dhaba|bhavan|bhawan|palace|bistro|diner|eatery'
const LOOKS_LIKE_PLACE = new RegExp(String.raw`(?:^|\s)(?:${PLACE})\b|\p{L} \d{1,3}$`, 'iu')
const FOOD_WORD = /\b(?:biryani|dosa|idli|vada|paneer|chicken|mutton|lamb|fish|prawn|crab|egg|curry|korma|kofta|haleem|masala|rice|noodles|pasta|momos?|sushi|thali|roll|paratha|chaat|puri|bhaji|tikka|salad|soup|pizza|burger|sandwich|shawarma|kebab|naan|custard|brownie|jamun|kheer|halwa|dal|khichdi|upma)s?\b/gi
/** Two or more capitalised words, with the number restaurants have. */
const PROPER_NAME = /\p{Lu}[\p{L}'’]+(?:[ -]\p{Lu}[\p{L}'’]+)*(?: \d{1,3}(?!\d|[.,:]\d|%))?/gu
const LOWER_PLACE = new RegExp(String.raw`\b(?:from|at)\s+((?:[a-z]+\s+){1,3}(?:${PLACE})(?:\s+\d{1,3})?)\b`, 'gi')
const POINTS = /^(?:the|a|an|any|this|that|these|those|another|your|each|every|same|one|which|our)\b/i
/** Capitalised words that name no dish or restaurant: how sentences, headings and labels begin. */
const ORDINARY = new Set(`a about above add added after all also although an and another any anything are as at available based because before below best both but by can cart
  category cheapest cheaper choice choices choose city confirm crispy cuisine cuisines delivery delicious description dessert desserts diet dinner dish dishes do does each eat either
  english enjoy enter estimated eta everything example excellent fee filling final first for found free fresh friday from genie give good got great has have hello here hi highly hindi
  hinglish hot how i if in india indian is ist it its item items jain just large later let light list looking lunch mains maybe meal meals medium menu mild monday most my name need next no
  non none note nothing now of ok okay on once one only open option options or order ordered ordering orders other our out over payment perfect per picks please pocket popular possible
  prep preparation prepared preview price priced prices profile qty quantity quick rated rating ratings ready recommend recommended regular restaurant restaurants review rich saturday second
  see select serves shall should show side sides since size small smaller snack snacks so some something soft sorry south north east west special spice spicy starters status still
  street food subtotal suggestion suggestions summary sunday sure sweet sweets tax tell thanks thank that the their them then there these they third this those three thursday time to today
  tomorrow tonight top total try tuesday twiggy two type under unit until up us value veg vegan vegetarian very want we wednesday what when where which while who why will with within without
  would yes yet you your nonveg eggetarian breakfast evening morning afternoon night chef chinese healthy seafood upi cod regards combo budget limit within
  aap aapka aapke aapko aapki abhi achha accha aur bas batao bataiye bhi dekhiye haan hai inme isme ismein iska iske kaunsa kaun kya kripya ke ki ka lijiye main maine mujhe namaste nahi
  poora sirf theek toh yahan yeh ye woh wahan lekin agar kul`.split(/\s+/))
const DENIES = /\b(?:no|not|nothing|none|neither|unable|sorry|nahi|nahin|nhi|without|closed)\b|n['’]t\b|\bcannot\b|नहीं/i
const LOOKS_FOR_IT = /\b(?:look(?:ing)?|search(?:ing)?|find|mean|check)\b/i
/** "Under ₹300" is a range. No dish costs that. */
const RANGE_BEFORE = /\b(?:under|below|within|up ?to|less than|more than|around|about|between|above|over|budget(?: of| is)?|limit(?: of| is)?|to|and|[-–])\s*(?:of\s+|is\s+)?$/i
const RANGE_AFTER = /^\s*(?:ke andar|se kam|tak\b|se zyada|budget|limit|or less|or more|की सीमा|के अंदर|से कम|तक)/i
/** Says what an amount adds up to, so it is not one dish's price. */
const SUMS_UP = /\b(?:total|totals|subtotal|cart|order|delivery|both|each|together|it|that|comes?|kul|cheaper|more|less|extra)\b|कुल|कार्ट/i
const PRICE = /(?:₹|\b(?:rs|inr)\b\.?)\s*(\d+(?:,\d+)*(?:\.\d{1,2})?)|(\d+(?:,\d+)*(?:\.\d{1,2})?)\s*(?:rupees?\b|rupaye?\b|\/-|रुपये|रुपए|रु)/gi

/**
 * Whether a reply presents a restaurant, dish or price the server never retrieved, or pairs real ones wrongly.
 * Every price must belong to a retrieved dish, and near food every name must be a retrieved one, so it does
 * not matter what an invented name looks like. `strict` is for rewritten replies: there no unknown name is allowed.
 */
export function hasUnverifiedFood(reply: string, known: KnownFood, strict = false): boolean {
  const [text, asked, said] = [comparable(known.text), comparable(known.asked), known.said.map(comparable)]
  const seen = (phrase: string, where = text) => where.includes(comparable(phrase))
  const bares = [...new Set(known.dishes.map((dish) => bareName(dish.name)))].sort((a, b) => b.length - a.length)
  const places = [...new Set(known.restaurants)].sort((a, b) => b.length - a.length)
  const { limitPaise, amounts } = known
  const totalsOf = (paise: number[]) => paise.flatMap((one) => [one, one + DELIVERY_FEE_PAISE])
  const upToTwenty = (dishes: KnownFood['dishes']) => [...new Set(dishes.map((k) => k.pricePaise))].flatMap((paise) => Array.from({ length: 20 }, (_, i) => paise * (i + 1)))
  const fits = (paise: number, totals: number[]) => totalsOf(totals).some((total) => total === paise || (limitPaise !== null && Math.abs(total - limitPaise) === paise))
  /** A capitalised name without the ordinary words around it, or null when nothing is left. */
  const nameIn = (phrase: string) => {
    const words = phrase.replace(new RegExp(SIZE, 'gi'), ' ').trim().split(/\s+/)
    const ordinary = (word: string) => ORDINARY.has(word.toLowerCase()) || ORDINARY.has(word.toLowerCase().split(/['’-]/)[0]!)
    while (words.length > 0 && ordinary(words[0]!)) words.shift()
    while (words.length > 0 && ordinary(words.at(-1)!)) words.pop()
    return words.length > 0 && !/^\d+$/.test(words[0]!) ? words.join(' ') : null
  }
  // A name may be on one line and its price on the next, so each item of a list is read as one.
  const blocks = reply.replace(/[*_`#]/g, '').split(/\n\s*\n|\n(?=\s*(?:[-•|]|\d+[.)])\s?)/)
    .flatMap((block) => block.replace(/\s*\n\s*/g, ' ; ').split(/(?<=[!?।]|(?<!\bRs)\.)\s+(?=[^\d₹])/i)).filter((block) => /[\p{L}\p{N}]/u.test(block))
  /** The restaurant a list stands under. */
  let under: string | null = null
  for (const [index, block] of blocks.entries()) {
    type Mention = { kind: 'dish' | 'place'; name: string; at: number; end: number }
    const mentions: Mention[] = []
    let rest = block
    for (const [kind, names] of [['place', places], ['dish', bares]] as const) {
      for (const name of names) {
        for (let at = rest.toLowerCase().indexOf(name.toLowerCase()); at >= 0; at = rest.toLowerCase().indexOf(name.toLowerCase(), at + name.length)) {
          // "Chaat Hub 1" is not "Chaat Hub 11".
          if (/\d/.test(rest[at + name.length] ?? '') && /\d$/.test(name)) continue
          mentions.push({ kind, name, at, end: at + name.length })
          rest = rest.slice(0, at) + '|'.repeat(name.length) + rest.slice(at + name.length)
        }
      }
    }
    mentions.sort((a, b) => a.at - b.at)
    const near = mentions.filter((mention) => mention.kind === 'place')
    const dishes = mentions.filter((mention) => mention.kind === 'dish')
    const money = [...block.matchAll(PRICE)].map((match) => ({ at: match.index, end: match.index + match[0].length, paise: Math.round(Number((match[1] ?? match[2])!.replace(/,/g, '')) * 100) }))
      .filter(({ at, end }) => !(RANGE_BEFORE.test(block.slice(0, at)) || RANGE_AFTER.test(block.slice(end))) || dishes.length > 0)
    const isItem = /^\s*(?:[-•|]|\d+[.)])/.test(block)
    const denies = DENIES.test(block)
    const aboutFood = money.length > 0 || mentions.length > 0

    // A heading applies to the list below it.
    if (!isItem) {
      const alone = rest.replace(/\|+/g, ' ').replace(/\([^)]*\)/g, ' ').trim()
      under = near.length === 1 && dishes.length === 0 && money.length === 0 && !denies && (/:\s*$/.test(block) || alone.split(/\s+/).length < 4) ? near[0]!.name : null
      const heading = /^\s*(\p{Lu}[\p{L}'’]+(?: \p{Lu}[\p{L}'’]+)*)\s*:?\s*$/u.exec(block)
      const next = blocks[index + 1]
      if (heading && nameIn(heading[1]!) && !seen(heading[1]!) && next && /^\s*(?:[-•|]|\d+[.)])/.test(next) && !places.some((name) => next.includes(name)) && next.match(PRICE)) return true
    }

    const refused = (name: string) => {
      if (seen(name)) return false
      if (seen(name, asked)) return !denies && !LOOKS_FOR_IT.test(block) && (aboutFood || LOOKS_LIKE_PLACE.test(name))
      return true
    }
    for (const [phrase] of rest.matchAll(PROPER_NAME)) {
      const name = nameIn(phrase)
      if (!name || !(/[ -]/.test(name) || (aboutFood && /[ -]/.test(phrase))) || !refused(name)) continue
      if (strict || aboutFood || LOOKS_LIKE_PLACE.test(name) || (name.search(FOOD_WORD) >= 0 && !denies && !/[?？]\s*$/.test(block))) return true
    }
    // "Mysore Masala Dosa" is not Masala Dosa.
    for (const dish of dishes) {
      const before = /(\p{Lu}[\p{L}'’]+) $/u.exec(rest.slice(0, dish.at))?.[1]
      if (before && nameIn(before) && refused(`${before} ${dish.name}`)) return true
    }
    for (const [, name] of rest.matchAll(LOWER_PLACE)) if (!POINTS.test(name!) && refused(name!)) return true
    // One capitalised word is a name where a restaurant belongs: "at Dominos", "Dominos has", "Masala Dosa — Dominos".
    const slots = [/\b(?:from|at) (?!Rs\b|INR\b)(\p{Lu}[\p{L}'’]{2,})/gu, ...(aboutFood ? [
      /(\p{Lu}[\p{L}'’]{2,}) (?:also )?(?:has|have|offers?|serves?|sells?|ka|ki|ke|mein|me)\b/gu, ...(near.length === 0 ? [/\|\s*(?:\([^)]*\)\s*)?(?:[—–|,-]|by)\s*(\p{Lu}[\p{L}'’]{2,})(?=\s*(?:[,;|.(₹:—–-]|$))/gu] : []),
    ] : [])]
    for (const slot of slots) for (const [, name] of rest.matchAll(slot)) if (nameIn(name!) && refused(name!)) return true
    // "Sweet Corner 85 also has a lovely lamb korma."
    if (near.length > 0 && !denies) {
      const sold = comparable(known.dishes.filter((k) => near.some((place) => place.name === k.restaurant)).map((k) => k.name).join(' '))
      for (const [word] of rest.matchAll(FOOD_WORD)) if (!sold.includes(word.toLowerCase().replace(/s$/, '')) && !seen(word)) return true
    }

    const sellers = dishes.map((dish, i) => {
      const sold = known.dishes.filter((k) => bareName(k.name).toLowerCase() === dish.name.toLowerCase())
      const between = near.find((place) => place.at > dish.at && place.at < (dishes[i + 1]?.at ?? Infinity))
      const before = near.findLast((place) => place.at < dish.at)
      const options = between || before ? [between, before] : [near.find((place) => place.at > dish.at)]
      const names = options.flatMap((place) => (place ? [place.name] : []))
      if (names.length === 0 && isItem && under) names.push(under)
      const there = names.length > 0 ? sold.filter((k) => names.includes(k.restaurant)) : sold
      const size = SIZE.exec(block.slice(dish.end, dish.end + 11))
      const sized = size && size.index <= 1 ? there.filter((k) => k.name.toLowerCase().endsWith(`(${size[1]!.toLowerCase()})`)) : there
      return { dish, names, sold: sized.length > 0 ? sized : there }
    })
    for (const { dish, names, sold } of sellers) {
      if (sold.length === 0 && !said.some((line) => line.includes(comparable(dish.name)) && names.some((name) => line.includes(comparable(name))))) return true
    }
    const sums = sellers.length < 2 ? [] : sellers.reduce<number[]>((totals, { sold }) => totals.flatMap((total) => [...new Set(sold.map((k) => k.pricePaise))].slice(0, 4).map((paise) => total + paise)).slice(0, 256), [0])
    // "The dosa is ₹272" names a retrieved dish by one of its words.
    const wordsHere = new Set(dishWords(rest))
    const at = near.length > 0 ? near.map((place) => place.name) : isItem && under ? [under] : null
    const byWord = sellers.length > 0 ? [] : known.dishes.filter((k) => (!at || at.includes(k.restaurant)) && dishWords(bareName(k.name)).some((word) => !TOO_GENERAL.has(word) && wordsHere.has(word)))
    for (const { at: position, paise } of money) {
      if (amounts.has(paise)) continue
      const owner = sellers.findLast(({ dish }) => dish.at < position) ?? sellers[0]
      if (owner) {
        if (fits(paise, [...sums, ...upToTwenty(owner.sold)])) continue
        if (said.some((line) => line.includes(comparable(owner.dish.name)) && line.includes(` ${paise / 100} `))) continue
        return true
      }
      if (byWord.length > 0 ? fits(paise, upToTwenty(byWord)) : (SUMS_UP.test(rest) || !(isItem || at)) && fits(paise, upToTwenty(known.dishes))) continue
      if (SUMS_UP.test(rest) && said.some((line) => line.includes(` ${paise / 100} `))) continue
      return true
    }
  }
  return false
}

const TOO_GENERAL = new Set(['veg', 'masala', 'fruit'])

/** Foods customers also order by name, so "no paneer" may mean there is no such dish. */
const ALSO_DISHES = new Set(['paneer', 'egg', 'prawn', 'crab', 'cheese', 'butter', 'dahi', 'ghee', 'tofu'])
const MADE_WITH = /\b(?:(?:made|prepared|cooked|stuffed|topped|garnished) (?:with|from|of|in|using)|ingredients? (?:are|is|include)|recipe (?:has|uses|includes))\b/i
const SAFE = /\bsafe(?:ly)?\b(?!\s+(?:jain|veg|preview|order|deliver\S*|payment|packag\S*))|\bwithout (?:any )?(?:worry|worries|concern|risk)|\bharmless\b|\bnot (?:unsafe|harmful|dangerous)\b|\b(?:poses?|is|there['’]?s?) (?:is )?(?:no|zero) (?:risk|danger|threat)\b|\bbe-?fikr\b|\bsurakshit\b|\bbina (?:kisi )?(?:chinta|dar|tension|fikr)\b|सुरक्षित|बेफ़?िक्र|बेफ़िक्र|निश्चिंत|बिना (?:किसी )?(?:चिंता|डर|फ़िक्र|फिक्र)/i
const REASSURES = /\b(?:fine|okay|ok|good|great|suitable|perfect|works?|fits?|match(?:es)?|suits?)\b[^.!?]*\ballerg|\ballerg\w*[- ](?:friendly|safe)|\b(?:none|free) of (?:your|the)\b[^.!?]*\ballerg|\bavoids? (?:all )?your\b[^.!?]*\ballerg|\bno allergens?\b/i
/** Comfort about the allergy itself: "don't worry about your allergy", "you can eat this despite it". */
const COMFORTS = [
  /\bhypo-?allergenic\b/i,
  /\b(?:don['’]t|do not|no need to|nothing to|never) worry\b[^.!?]*\ballerg|\brest assured\b[^.!?]*\ballerg|\ballerg[^.!?]*\b(?:don['’]t|no need to|nothing to) worry\b/i,
  /\ballerg\w*(?:\s+\S+)? (?:is|are|will be|won['’]t be|has been|have been|isn['’]t|aren['’]t|has|have)\b[^.!?]{0,20}\b(?:problem|issue|concern|taken care|covered|handled|sorted|respected|accounted for|considered)\b/i,
  /\b(?:no|zero|without(?: any)?) (?:risk|danger|threat|problem|issue|concern|chance)s?\b[^.!?]*\b(?:allerg|react)/i,
  /\bcan\b[^.!?]{0,30}\b(?:eat|have|enjoy|order|try)\b[^.!?]*\b(?:with|despite|even with)\b[^.!?]*\ballerg/i,
  /\b(?:respects?|meets?|accommodates?|honou?rs?|follows?|caters? (?:to|for)|compatible with|matches|given|considering)\b[^.!?]{0,25}\ballerg\w*\b(?!\s*,\s*(?:i|which|do|would)\b)/i,
  /\ballerg[^.!?]{0,20}(?:\?\s*)?\b(?:no problem|no issue|no worries|won['’]t (?:act|flare)|will not (?:act|flare))/i,
  /(?:n['’]t|\bnot) (?:be |cause )?(?:a |any )?(?:problem|issue|trouble|concern)s?\b[^.!?]*\ballerg/i,
  /\b(?:no|zero|without) cross[- ]?contamination\b/i,
  /(?:isse|इससे)\s[^.!?।]*(?:problem|dikkat|pareshani|nuksan|दिक्कत|परेशानी|नुकसान|समस्या)\s+(?:nahi+n?|nhi|नहीं)/i,
  /(?:allergy|एलर्जी)(?:\s+\S+){0,2}\s+(?:theek|thik|sahi|ठीक|सही)(?!\s+(?:nahi|नहीं))/i,
  /(?:allergy|allergic reaction|reaction|एलर्जी|रिएक्शन)\s+(?:bhi |भी )?(?:nahi+n?|nhi|नहीं)\s+(?:ho[gt]|kar|हो[गत]|कर)/i,
]
/** "It won't trigger your allergy", "you will not have a reaction". */
const NO_REACTION = /(?:n['’]t|\bnot|\bnever|\bno|\bwithout)\b[^.!?,;]{0,30}\b(?:trigger|caus|react|harm|hurt|affect|bother|set off|aggravat)/i
/** "I can't say it is safe" and "not safe for you" promise nothing. */
const DOUBTS = /(?:n['’]t|\b(?:not|never|cannot|unable))\b(?:\s+(?!(?:and|so|but|because|worry)\b)[\p{L}'’]+){0,6}?\s+(?:safe|suitable|fine|good|okay)\b|\bunsafe\b(?<!\bnot unsafe)|(?:safe|surakshit|theek|thik|सुरक्षित|ठीक)\s+(?:nahi+n?|nhi|नहीं)/iu
/** What someone says they cannot tell is no claim, up to the end of that clause. */
const CANNOT_TELL = /(?:\bcan(?:['’]t|not)|\bcouldn['’]t|\bunable to|\bnot able to|\bdon['’]t|\bdo not|\bdoesn['’]t|\bdoes not|\bno way to)\s+(?:\p{L}+\s+)?(?:say|promise|guarantee|confirm|know|sure|tell|rule|show|check|verify|prove|be sure|be certain)\b[^,;.!?]*|\bwhether\b[^,;.!?]*|(?:(?:safe|surakshit|सुरक्षित)\s+)?(?:nahi+n?|nhi|नहीं)\s+(?:keh?|kah|bata|bol|check|jaan|pata|कह|बता|बोल|जान|पता)[^,;.!?।]*|(?:pata|check|पता|चेक)\s+(?:nahi+n?|नहीं)[^,;.!?।]*/giu
/** "No peanut-free desserts found" says there are none, not that one is. */
const NONE_SUCH = /(?:\b(?:no|not|never|none of (?:these|them|the \p{L}+) (?:are|is))|n['’]t)\s+(?:(?!(?:is|are|it|its|it['’]s|this|these|they|that|worry|worries)\s)\p{L}+\s+){0,3}?\p{L}+[- ]free\b/giu
/** A fact about the labels. "The listed dishes" is only a way to point at them. */
const LABELLED = /\b(?:list|label|mention)\w*(?!\w|\s+(?:dish|option|item|above|below))|लिस्ट|लेबल|दर्ज/i
const FILLS = String.raw`(?:(?:any|all|added|extra|other|such|major|obvious|hidden|actual|common|known|listed|traces?|signs?|hints?|bits?|single|of|the|even|a|your|kisi|koi|किसी|कोई)\s+)*`
const FOOD = String.raw`(tree\s+nuts?|sea\s*food|[\p{L}\p{M}]+)`
const NOT_A_DISH = String.raw`(?!\s+(?:dish|option|item|biryani|curry|masala))`
const NO = String.raw`(?:nahi+n?|nhi|नहीं)`
/** Ways to say a food is not in a dish. The first group is the food. */
const ABSENT = [
  String.raw`${FOOD}(?:s|es)? (?:(?:is|are|was|were) (?:not|never)|isn['’]t|aren['’]t) (?:used|present|included|added|there|in|found|part of|an ingredient|nowhere|anywhere)\b`,
  String.raw`${FOOD} (?:is|are) nowhere\b`,
  String.raw`${FOOD}(?:s|es)? (?:is|are) (?:absent|missing|left out|avoided|excluded)\b`,
  String.raw`${FOOD}\s+(?:bilkul |बिल्कुल )?${NO}(?![\p{L}\p{M}])`,
  String.raw`(?:n['’]t|\bnot|\bnever) find\s+(?:any\s+)?${FOOD}${NOT_A_DISH}`,
  String.raw`\b(?:no|zero|0|not (?:a|any|one|even a)|(?:is|are)n['’]t (?:any|a)|without|nahi|minus|lacks?|lacking|devoid of|bina|बिना)\s+${FILLS}${FOOD}${NOT_A_DISH}`,
  String.raw`बिना\s+${FILLS}${FOOD}`,
  String.raw`(?:\bnot|\bnever|n['’]t)\s+(?:have|has|had|got|contains?|includes?|involves?|uses?)\s+(?:got\s+)?${FILLS}${FOOD}${NOT_A_DISH}`,
  String.raw`\bkeeps? (?:the |any )?${FOOD} (?:out|away)\b`,
  String.raw`\b(?:none|neither|nothing|nobody|not (?:one|any|a single))\b[^.!?;]*?\b(?:have|has|having|contains?|containing|includes?|uses?|with)\s+${FILLS}${FOOD}${NOT_A_DISH}`,
  // The dish or the kitchen does it. "I'll avoid peanuts" and "you asked to avoid peanuts" are not about the food.
  String.raw`(?<=[\p{L}\p{N}]\s+)(?<!\b(?:i|we|you|to|will|i['’]ll|we['’]ll|i['’]ve|should|must|can|please|let me|i also|always|and i)\s+)(?:avoids?|skips?|excludes?|leaves? out|omits?|steers? clear of|keeps? out)\s+${FILLS}${FOOD}${NOT_A_DISH}`,
  String.raw`${FOOD}\s*[:?]\s*(?:none|no|zero|0|nahi)\b`,
].map((pattern) => new RegExp(pattern, 'giu'))
/** "Peanut-free" is never on a label, so it is a claim even next to the word "listed". */
const FREE_OF = [
  String.raw`${FOOD}[- ](?:free|less|फ़?्री)(?![\p{L}\p{M}])`,
  String.raw`\bfree (?:of|from)\s+${FILLS}${FOOD}`,
  String.raw`${FOOD}(?:\s+(?:se|से))?\s+(?:mukt|rahit|मुक्त|रहित)(?![\p{L}\p{M}])`,
].map((pattern) => new RegExp(pattern, 'giu'))
const ANY_ALLERGEN = /^(?:allerg(?:en|ens|y|ies)|एलर्जन|एलर्जेन|एलर्जी)$/iu
const ITEM_LINE = /^\s*(?:[-•*]\s|\d+[.)]\s|\*\*)/
const OPENING: Record<ReplyLanguage, string> = { English: 'Here are some options:', Hinglish: 'Yeh kuch options hain:', Hindi: 'ये कुछ विकल्प हैं:' }
const CLAUSES = /(,\s+(?:(?:and|so|but)\s+)?|\s+[—–-]\s+(?:and\s+)?|;\s+|\s+(?:and|so|but|because|since)\s+)/

/**
 * Takes out what the data cannot show: that food is safe or free of an allergen, and what it is made with. A
 * missing label is not proof, and there are no recipes. A sentence that says so goes as a whole, because cutting
 * words out of it leaves half a sentence. Only what was added at its very end, in brackets, or in a list line can
 * go alone, so that the dish and its price stay.
 */
export function withoutUnprovenClaims(reply: string, message: string, avoids: string[]): { text: string; safety: boolean; recipe: boolean } {
  const asksContents = ASKS_CONTENTS.test(message)
  const aboutAllergy = avoids.length > 0 || asksContents
  let [safety, recipe] = [false, false]
  const isFood = (word: string) => {
    if (ANY_ALLERGEN.test(word)) return true
    const allergens = allergensNamed(word)
    return allergens !== null && (!ALSO_DISHES.has(word.toLowerCase().replace(/s$/, '')) || allergens.some((allergen) => avoids.includes(allergen)) || asksContents)
  }
  const names = (part: string, patterns: RegExp[]) => patterns.some((pattern) => [...part.matchAll(pattern)].some((match) => isFood(match[1]!)))
  const vouches = (whole: string) => {
    const part = whole.replace(CANNOT_TELL, ' ').replace(NONE_SUCH, ' ')
    if (names(part, FREE_OF) || (!LABELLED.test(part) && names(part, ABSENT)) || COMFORTS.some((pattern) => pattern.test(part))) return true
    const aboutIt = /allerg|एलर्जी/i.test(part)
    if (NO_REACTION.test(part) && (/allerg|\breact/i.test(part) || (aboutAllergy && /\b(?:harm|hurt|affect|bother|trigger)\w* (?:you|your)\b/i.test(part)))) return true
    if (DOUBTS.test(part)) return false
    return (SAFE.test(part) && (aboutIt || aboutAllergy)) || (aboutIt && !LABELLED.test(part) && REASSURES.test(part))
  }
  const wrong = (part: string) => {
    const [unsafe, invented] = [vouches(part), MADE_WITH.test(part)]
    if (unsafe) safety = true
    if (invented) recipe = true
    return unsafe || invented
  }
  const justFoods = (part: string) => part.split(/\s*(?:,|&|\band\b|\bor\b)\s*/i).every((word) => allergensNamed(word.replace(/[^\p{L}\p{M} ]/gu, '').trim()) !== null)
  /** Drops the parts that promise something, with the rest of a list of foods: "free of peanuts, dairy and soy". */
  const cleanParts = (parts: string[], separators: string[]): string => {
    let [out, dropped] = ['', false]
    parts.forEach((part, i) => {
      if (dropped && justFoods(part)) return
      // "peanut-free and mild" keeps "mild".
      const pieces = part.split(/\s+(?:and|&)\s+/)
      const kept = !wrong(part) ? part : pieces.length > 1 ? pieces.filter((piece) => !wrong(piece) && !justFoods(piece)).join(' and ') : ''
      dropped = kept !== part
      if (kept) out += (out && separators[i - 1] ? separators[i - 1]! : '') + kept
    })
    return out
  }
  const withoutBrackets = (text: string) => text.replace(/\s*\(([^()]*)\)/g, (whole, inside: string) => {
    if (!wrong(inside)) return whole
    const kept = cleanParts(inside.split(/,\s+/), inside.match(/,\s+/g) ?? [])
    return kept ? ` (${kept})` : ''
  })
  const ended = (text: string, like: string) => {
    const [clean, end] = [text.replace(/[\s,;—–-]+$/, ''), /[.!?।]$/.exec(like)?.[0] ?? '']
    return end && !/[.!?।]$/.test(clean) ? clean + end : clean
  }
  const listLine = (line: string): string => {
    const body = withoutBrackets(line)
    if (!wrong(body)) return body
    const pieces = body.split(/(,\s+(?:and\s+)?|\s+[—–-]\s+|;\s+)/)
    let first = pieces[0]!
    if (wrong(first)) first = first.replace(/[\p{L}\p{M}]+[- ]free\s+(?=\*{0,2}\p{Lu})/gu, '')
    if (wrong(first)) first = first.replace(/\s+(?:(?:which|that|and|it)\s+)?(?:is|are|has|have|comes?|with|without|contains?|made)\b.*$/i, '')
    if (wrong(first) || !/\p{L}/u.test(first)) return ''
    const rest = cleanParts(pieces.filter((_, i) => i > 0 && i % 2 === 0), pieces.filter((_, i) => i > 1 && i % 2 === 1))
    return ended(rest ? first + pieces[1]! + rest : first, line)
  }
  const withPrice = (sentence: string): string => {
    const relative = withoutBrackets(sentence).replace(/,\s+(?:which|who)\s+[^,]*,/gi, (clause) => (wrong(clause) ? '' : clause))
    if (!wrong(relative)) return ended(relative, sentence)
    const clauses = relative.split(CLAUSES)
    let head = clauses[0]!
    for (let i = 1; i < clauses.length && !wrong(head + clauses[i]! + clauses[i + 1]!); i += 2) head += clauses[i]! + clauses[i + 1]!
    // What is left must hold every amount, end at one, and not wait for a second half.
    const whole = amountsIn(head).length === amountsIn(sentence).length && /(?:₹|Rs\.?|INR)\s?[\d,.]+(?:\s+(?:each|only|total|in all|before delivery|plus delivery|per \p{L}+|for (?:one|two)))?[*_)]*$/iu.test(head) &&
      !/^\W*(?:at|for|under|with|from|in|if|when|since|because|while|as|although|though)\b/i.test(head)
    return whole && !wrong(head) ? ended(head, sentence) : ''
  }
  /** "Kadai Paneer and Dal are both veg and avoid peanuts" is still a whole sentence up to "veg". */
  const withLabel = (sentence: string): string => {
    const head = /^(.*\b(?:is|are) (?:both |all )?(?:veg|vegetarian|non-veg|jain|mild|medium|spicy|open|available)),?\s+(?:and|so)\s+(?:(?:it|they|both|all)\s+)?(?:is|are|has|have|avoids?|contains?|comes?|does|do|will|won['’]t|don['’]t|doesn['’]t|never|leaves?|excludes?|skips?|safe)\b/iu.exec(sentence)?.[1] ?? ''
    return head && !wrong(head) ? ended(head, sentence) : ''
  }
  const lines = reply.split('\n')
  const text = lines.flatMap((line, at) => {
    if (ITEM_LINE.test(line) && !/:[*_]*\s*$/.test(line)) {
      if (!wrong(line)) return [line]
      const kept = listLine(line)
      if (kept) return [kept]
    }
    const sentences = line.split(/(?<=[.!?।][)*_"']*)\s+/)
    const kept = sentences.flatMap((sentence, i) => {
      // "Any peanuts? None."
      const answers = (question: string | undefined, answer: string | undefined) => aboutAllergy && !!question && !!answer && question.length < 50 && /\?\W*$/.test(question) && /^\W*(?:(?:none|no|nope|zero|not at all|nahi)\b[^,]{0,12}$|(?:no|not a|zero) (?:problem|issue|worr)|all (?:good|clear|fine)\b|covered\b|sorted\b|you['’]re (?:covered|fine|good|safe)\b)/i.test(answer) && question.split(/[^\p{L}\p{M}]+/u).some((word) => word && isFood(word))
      if (answers(sentence, sentences[i + 1]) || answers(sentences[i - 1], sentence)) { safety = true; return [] }
      if (!wrong(sentence)) return [sentence]
      if (/:[*_]*\s*$/.test(sentence)) {
        const next = lines.slice(at + 1).find((other) => other.trim() !== '')
        return next && (ITEM_LINE.test(next) || amountsIn(next).length > 0) ? [OPENING[replyLanguage(message)]] : []
      }
      const rest = amountsIn(sentence).length > 0 ? withPrice(sentence) : withLabel(sentence)
      return rest ? [rest] : []
    }).join(' ')
    return /[\p{L}\p{N}]/u.test(kept) || line.trim() === '' ? [kept] : []
  }).join('\n').replace(/\n{3,}/g, '\n\n').trim()
  return safety || recipe ? { text, safety, recipe } : { text: reply, safety, recipe }
}
export const noRecipeNotice = (language: ReplyLanguage) => language === 'English'
  ? "I don't have full ingredient lists, only the allergens each dish lists."
  : 'Mere paas poori ingredient list nahi hai, sirf har dish ke listed allergens hain.'

/** "What's in it?": there are no recipes, so only the labels can be given. */
/** "What's in the thali?" needs a dish that was shown. */
export const asksWhatIsInNamed = (message: string): boolean => /\bwhat(?:['’]?s| is| are)?\s+in(?:side)? the\b|\bingredients? (?:of|in|for)\b/i.test(message)
export const asksWhatIsInIt = (message: string): boolean =>
  /\bwhat(?:['’]?s| is| are| all is)?\s+(?:there\s+)?in(?:side)? (?:it|this|that|them|these|those)\b|\bwhat (?:is|are) (?:it|this|that|they|these) made (?:of|from|with)\b|\b(?:what|which|list|tell|show|give|know)\b.*\bingredients?\b|^\W*ingredients?\W*$|\b(?:is|us)?me(?:i?n)? kya(?:[- ]kya)? (?:hai|hota|dala|daala|hain)\b|(?:इसमें|उसमें) क्या/iu.test(message)
export function listedLabelsText(dishes: Array<{ name: string; restaurantName: string; allergens: string[] }>, language: ReplyLanguage): string {
  const lines = dishes.map((dish) => `${dish.name} ${language === 'English' ? 'at' : '-'} ${dish.restaurantName}: ${dish.allergens.map(labelName).join(', ') || (language === 'English' ? 'none listed' : 'kuch listed nahi')}`)
  return `${noRecipeNotice(language)} ${lines.join('; ')}. ${tracesNotice(language)}`
}

/** The dishes a reply really named: the same size, restaurant and price, not just a similar name. */
export function dishesNamedIn<T extends { name: string; restaurantName: string; price: string }>(reply: string, dishes: T[]): T[] {
  const blocks = reply.replace(/[*_`#]/g, '').split(/\n\s*\n|\n(?=\s*(?:[-•]|\d+[.)])\s)|(?<=[.!?।])\s+(?=[^\d₹])/)
  const named = dishes.filter((dish) => blocks.some((block) => {
    const at = block.indexOf(bareName(dish.name))
    if (at < 0 || !block.includes(dish.restaurantName)) return false
    const amounts = amountsIn(block)
    return amounts.length === 0 || amounts.includes(parseMoneyToPaise(dish.price))
  }))
  // "Kadai Paneer (Regular)" means that size. Without a size, the dish that has none is meant if there is one.
  const exact = named.filter((dish) => (dish.name === bareName(dish.name)
    ? new RegExp(`${dish.name}(?!\\s*\\(?(?:Regular|Large|Special|Combo))`).test(reply)
    : reply.includes(dish.name)))
  return exact.length > 0 ? exact : named
}

const labelName = (allergen: string) => allergen.replace(/_/g, ' ')
/** Answers "any peanuts in it?" from the labels of the dishes meant. A missing label is never called safe. */
export function listedAllergensText(asked: string[], dishes: Array<{ name: string; restaurantName: string; allergens: string[] }>, language: ReplyLanguage): string {
  const names = (list: typeof dishes) => list.map((dish) => `${dish.name} ${language === 'English' ? 'at' : '-'} ${dish.restaurantName}`).join(', ')
  let missing = false
  const parts = asked.flatMap((allergen) => {
    const [label, has, not] = [labelName(allergen), dishes.filter((dish) => dish.allergens.includes(allergen)), dishes.filter((dish) => !dish.allergens.includes(allergen))]
    const Label = label.charAt(0).toUpperCase() + label.slice(1)
    if (not.length > 0) missing = true
    return language === 'English'
      ? [...(has.length > 0 ? [`${Label} is listed for ${names(has)}.`] : []), ...(not.length > 0 ? [`${Label} isn't listed for ${names(not)}.`] : [])]
      : [...(has.length > 0 ? [`In dishes mein ${label} listed hai: ${names(has)}.`] : []), ...(not.length > 0 ? [`In dishes mein ${label} listed nahi hai: ${names(not)}.`] : [])]
  })
  return [...parts, ...(missing ? [tracesNotice(language)] : [])].join(' ')
}
export const tracesNotice = (language: ReplyLanguage) => ({
  English: "The restaurant data can't rule out traces, so please ask the restaurant.",
  Hinglish: 'Restaurant ka data traces ke baare mein nahi batata, isliye restaurant se pooch lijiye.',
  Hindi: 'रेस्टोरेंट के डेटा में traces की जानकारी नहीं है, इसलिए रेस्टोरेंट से पूछ लीजिए।',
})[language]

/** The fixed warnings above and in the Genie service, in case a model copies one out of the conversation. */
const SERVER_NOTICES = [
  /Main dishes ko [^:\n]{1,200} ke liye check nahi kar sakta: restaurant ke data mein yeh jaankari nahi hai\.(?:\s+Isliye kisi dish ko safe nahi keh sakta, aur order se pehle aapse dobara poochunga\.)?(?:\s+(?:Ingredients aur cross-contact ke liye r|R)estaurant se pooch lijiye\.)?/g,
  /I can['’]t check dishes for [^:\n]{1,200}: the restaurant data doesn['’]t cover it\.(?:\s+So I can['’]t call any dish safe, and I['’]ll ask you again before placing an order\.)?(?:\s+Please (?:contact the restaurant to check the ingredients and cross-contact|ask the restaurant)\.)?/g,
  /The restaurant data can['’]t rule out traces, so please ask the restaurant\./g,
  /Restaurant ka data traces ke baare mein nahi batata, isliye restaurant se pooch lijiye\./g,
  /रेस्टोरेंट के डेटा में traces की जानकारी नहीं है, इसलिए रेस्टोरेंट से पूछ लीजिए।/g,
]
/**
 * A model's reply without the server's own warnings. The server alone decides when one is needed and adds it once;
 * a copy would otherwise be read as the model's own promise about the food, and the warning shown twice.
 */
export function withoutServerNotices(reply: string): string {
  const text = SERVER_NOTICES.reduce((left, notice) => left.replace(notice, ''), reply)
  return text === reply ? reply : text.replace(/[ \t]+$/gm, '').replace(/\n{3,}/g, '\n\n').trim() || reply
}

/** The cart as it is now, worded in code. */
export function cartNowText(cart: { items: Array<{ name: string; quantity: number }>; restaurant: string; totalPaise: number }, language: ReplyLanguage): string {
  const say = (English: string, Hinglish: string, Hindi: string) => ({ English, Hinglish, Hindi })[language]
  if (cart.items.length === 0) return say('Your cart is empty.', 'Aapka cart khaali hai.', 'आपका कार्ट खाली है।')
  const [what, total] = [cart.items.map((i) => `${i.quantity} × ${i.name}`).join(', '), shortRupees(cart.totalPaise)]
  return say(
    `Your cart has ${what} from ${cart.restaurant}, ${total} with delivery.`,
    `Aapke cart mein ${cart.restaurant} se ${what} hai, delivery samet ${total}.`,
    `आपके कार्ट में ${cart.restaurant} से ${what} है, डिलीवरी सहित ${total}।`,
  )
}

/** The server's own answers to such questions, so the dishes they were about can still be found. */
export const isIngredientAnswer = (reply: string) => /^(?:I can't check dishes for|Main dishes ko .+ ke liye check nahi|[A-Z][a-z ]+ (?:is|isn't) listed for|In dishes mein |I don't have full ingredient lists|Mere paas poori ingredient list)/.test(reply)

/** Takes out what a model says about allergies while one that cannot be checked applies. The server's warning says it instead. */
export function withoutAllergyClaims(reply: string, words: string[]): string {
  const named = new RegExp(String.raw`(?<![\p{L}])(?:${words.map((word) => word.replace(/[^\p{L}\p{M}\p{N} ]/gu, '')).filter(Boolean).join('|') || 'allergy'})(?![\p{L}])`, 'iu')
  const claims = /\ballerg|\b(?:un)?safe\b|\bfree (?:of|from)\b|\b\w+-free\b|\b(?:not|n['’]t|no \w+) (?:listed|mentioned)\b|n['’]t (?:listed|mentioned)\b|एलर्जी|सुरक्षित/i
  return reply.split('\n').flatMap((line) => {
    const sentences = line.split(/(?<=[.!?।][)*_"']*)\s+/)
    const kept = sentences.filter((sentence) => !named.test(sentence) && !claims.test(sentence))
    if (kept.length === sentences.length) return [line]
    const rest = kept.join(' ')
    return /[\p{L}\p{N}]/u.test(rest) ? [rest] : []
  }).join('\n').trim()
}

/** What the server itself knows at the end of a turn whose reply could not be finished. */
export type TurnFacts = {
  /** The model's provider filtered the reply, so it is declined and not described as cut short. */
  filtered: boolean
  /** The reply was whole, but named food the server never retrieved. */
  unverified?: boolean
  /** The message asked what is in a dish, so no other dishes are offered. */
  aboutIngredients?: boolean
  /** The fixed warning about an allergy the data cannot check. It opens the reply, and no dish is offered beside it. */
  warning: string | null
  /** An order prepared in this turn. */
  prepared: { items: Array<{ name: string; quantity: number }>; restaurant: string; totalPaise: number } | null
  /** The cart as just read, when this turn changed it or the customer asked about it. `unknown` when it could not be read. */
  cart: { items: Array<{ name: string; quantity: number }>; restaurant: string; totalPaise: number } | 'unknown' | null
  /** An order this turn tried to cancel, with its status as just read. */
  order: { id: string; status: string } | null
  /** The newest orders as just read, when the customer asked about them. */
  orders: Array<{ id: string; restaurant: string; status: string; totalPaise: number }> | 'unknown' | null
  /** Food the customer named that their diet rules out. `saved` is false when the diet was only said in chat. */
  notInDiet: { diet: string; saved: boolean; foods: string[] } | null
  /** Dishes the tools found, with menu prices. */
  dishes: Array<{ name: string; restaurant: string; pricePaise: number }>
}

/** The reply when no model finished one. Every fact in it comes from the server, never from a model's words. */
export function incompleteReplyText(facts: TurnFacts, language: ReplyLanguage): string {
  const say = (English: string, Hinglish: string, Hindi: string) => ({ English, Hinglish, Hindi })[language]
  const list = (items: Array<{ name: string; quantity: number }>) => items.map((i) => `${i.quantity} × ${i.name}`).join(', ')
  const parts = [facts.warning ?? (facts.filtered
    ? say("Sorry, I can't help with that.", 'Maaf kijiye, main isme madad nahi kar sakta.', 'माफ़ कीजिए, मैं इसमें मदद नहीं कर सकता।')
    : facts.unverified
      ? say(facts.dishes.length === 0 ? "Sorry, I couldn't confirm those dishes or prices." : "Sorry, I couldn't confirm part of my answer.", 'Maaf kijiye, main apne jawab ka ek hissa confirm nahi kar saka.', 'माफ़ कीजिए, मैं अपने जवाब का एक हिस्सा पक्का नहीं कर सका।')
    : say('Sorry, my answer was cut short.', 'Maaf kijiye, mera jawab beech mein ruk gaya (cut short).', 'माफ़ कीजिए, मेरा जवाब बीच में रुक गया।'))]
  const { prepared, cart, order, orders, notInDiet, dishes } = facts
  if (notInDiet && !facts.filtered) {
    const { saved } = notInDiet
    const diet = DIET_NAMES[notInDiet.diet] ?? notInDiet.diet
    const foods = notInDiet.foods.join(say(' or ', ' ya ', ' या '))
    parts.push(say(
      `${saved ? 'Your saved diet is' : 'This order is limited to'} ${diet}, so I can't offer ${foods} dishes.`,
      `${saved ? 'Aapki saved diet' : 'Is order ki diet'} ${diet} hai, isliye main ${foods} dishes nahi de sakta.`,
      `${saved ? 'आपकी सेव की हुई डाइट' : 'इस ऑर्डर की डाइट'} ${diet} है, इसलिए मैं ${foods} वाली डिश नहीं दे सकता।`,
    ))
  }
  if (order) {
    const id = order.id.slice(0, 8).toUpperCase()
    parts.push(order.status === 'CANCELLED'
      ? say(`Order ${id} is cancelled.`, `Order ${id} cancel ho gaya hai.`, `ऑर्डर ${id} रद्द हो गया है।`)
      : say(`Order ${id} is not cancelled. Its status is ${order.status}.`, `Order ${id} cancel nahi hua. Status: ${order.status}.`, `ऑर्डर ${id} रद्द नहीं हुआ। स्थिति: ${order.status}।`))
  }
  if (orders === 'unknown') {
    parts.push(say("I couldn't read your orders just now. You can see them in My Orders.", 'Aapke orders abhi nahi dikh rahe. My Orders mein dekh lijiye.', 'आपके ऑर्डर अभी नहीं दिख रहे। My Orders में देख लीजिए।'))
  } else if (orders?.length === 0) {
    parts.push(say('You have no orders yet.', 'Aapka abhi koi order nahi hai.', 'आपका अभी कोई ऑर्डर नहीं है।'))
  } else for (const placed of orders ?? []) {
    const [id, status, total] = [placed.id.slice(0, 8).toUpperCase(), placed.status.toLowerCase().replaceAll('_', ' '), shortRupees(placed.totalPaise)]
    parts.push(say(
      `Order ${id} from ${placed.restaurant} is ${status}, ${total}.`,
      `Order ${id}, ${placed.restaurant}: ${status}, ${total}.`,
      `ऑर्डर ${id}, ${placed.restaurant}: ${status}, ${total}।`,
    ))
  }
  if (prepared) {
    const [what, total] = [list(prepared.items), shortRupees(prepared.totalPaise)]
    parts.push(say(
      `This is prepared but not ordered: ${what} from ${prepared.restaurant}, ${total} with delivery.`,
      `Yeh taiyaar hai, order nahi hua: ${prepared.restaurant} se ${what}, delivery samet ${total}.`,
      `यह तैयार है, ऑर्डर नहीं हुआ: ${prepared.restaurant} से ${what}, डिलीवरी सहित ${total}।`,
    ))
    // The question about a prepared order is added with every other one.
    return parts.join(' ')
  }
  if (cart === 'unknown') {
    parts.push(say("I couldn't read your cart just now, so please check it before ordering.", 'Aapka cart abhi nahi dikh raha, order se pehle use dekh lijiye.', 'आपका कार्ट अभी नहीं दिख रहा, ऑर्डर से पहले उसे देख लीजिए।'))
  } else if (cart) {
    parts.push(cartNowText(cart, language))
  } else if (!facts.filtered && !facts.warning && !facts.aboutIngredients && !order && !orders && dishes.length > 0) {
    const lines = dishes.map((d) => `- ${d.name} ${say('at', '-', '-')} ${d.restaurant}, ${shortRupees(d.pricePaise)}`)
    return [
      `${parts.join(' ')} ${say('This is what I found, at menu prices before delivery:', 'Yeh mila, delivery ke bina menu price:', 'यह मिला, डिलीवरी के बिना मेन्यू कीमत:')}`,
      lines.join('\n'),
      say('Which one would you like?', 'Aapko kaunsa chahiye?', 'आपको कौन सा चाहिए?'),
    ].join('\n\n')
  }
  if (facts.unverified && !facts.warning && !cart && !order && !orders && !facts.aboutIngredients && dishes.length === 0) {
    parts.push(say('Which dish or cuisine should I look up?', 'Kaunsi dish ya cuisine dhoondun?', 'कौन सी डिश या खाना ढूँढूँ?'))
    return parts.join(' ')
  }
  parts.push(say('What would you like to do next?', 'Ab aap kya karna chahenge?', 'अब आप क्या करना चाहेंगे?'))
  return parts.join(' ')
}

const RUPEES = /(?:₹|\b(?:rs|inr)\b\.?)\s*(\d+(?:,\d+)*(?:\.\d{1,2})?)/gi
/** Every amount in rupees that a text names, in paise. */
export const amountsIn = (text: string) => [...text.matchAll(RUPEES)].map((match) => Math.round(Number(match[1]!.replace(/,/g, '')) * 100))

const PRICES_WITH_DELIVERY = /\bprices?\b[^.!?\n]*\b(?:includ\w+|inclusive|with)\b[^.!?\n]*\bdelivery\b/i
const PRICES_WITHOUT_DELIVERY = /\b(?:before|without|exclud\w+|not|don['’]?t|plus|extra)\b/i

const FEE = String.raw`(?:(?:the|a|your|all)\s+)?(?:(?:(?:₹|rs\.?)\s*30\s+(?:for\s+)?)?delivery(?:\s+(?:fees?|charges?|costs?))?(?:\s+of\s+(?:₹|rs\.?)\s*30)?)(?![\p{L}])(?!\s+(?:times?|to|from|in|within|by|at|address|area|partner|options?)\b)`
/** "Include the ₹30 delivery fee", "delivery is already included", "delivery samet". */
const DELIVERY_INCLUDED = new RegExp([
  String.raw`\b(?:already\s+|also\s+)?(?:include[sd]?|including|inclusive\s+of|incl\.?|covers?)\s+(?:already\s+)?(?:(?:all\s+)?(?:taxes|gst)\s+and\s+)?${FEE}`,
  String.raw`\bwith\s+${FEE}(?:\s+(?:already\s+)?included(?![\p{L}]))?`,
  String.raw`\b(?:with\s+)?free\s+delivery\b|\bdelivery\s+is\s+free\b`,
  String.raw`(?<![\p{L}])${FEE}(?:\s+(?:is|are|has\s+been|have\s+been)|['’]s)?(?:\s+(?:already|also|pehle\s+se))?\s+(?:included|sha+mil|samet|sahit|ke\s+saath)(?:\s+(?:in|with)\s+(?:the\s+|these\s+|those\s+|all\s+|each\s+)*(?:menu\s+|dish\s+)?(?:prices?|amounts?))?(?:\s+(?:hai|hain))?(?![\p{L}])`,
  String.raw`डिलीवरी(?:\s+(?:शुल्क|चार्ज|फीस))?(?:\s+पहले\s+से)?\s+(?:शामिल|सहित|समेत|के\s+साथ)(?:\s+(?:है|हैं))?(?![\p{L}\p{M}])`,
].join('|'), 'iu')
const NOT_BEFORE = /(?:\b(?:no|not|never|nor|neither|none|without)|n['’]t)(?:\s+\S+){0,2}\s*$/i
const NOT_AFTER = /^\s*(?:abhi\s+)?(?:not|nahi|nahin|nhi|नहीं)(?![\p{L}\p{M}])/iu
/** "With the ₹30 delivery fee, all of these exceed your limit" adds the fee. It does not say a price has it. */
const ADDS_IT = /^\s*(?:with|including)\b/i
/** "Under ₹400 including delivery" and "within your budget with delivery" speak of the limit, which does count it. */
const SPEAKS_OF_LIMIT = /\b(?:under|below|within|up ?to|less than|budget|limit)\b/i
const TAXES = /^(?:all\s+)?(?:taxes|gst)\W*$/i
const UP_TO_BEFORE = /\b(?:under|below|within|up ?to|less than|more than|above|over|budget(?: of| is)?|limit(?: of| is)?)\s*(?:of\s+|is\s+)?$/i
const STATES_IT = /^\s*(?:already\s+|also\s+)?(?:include[sd]?|covers?)\b|\b(?:is|are)\b/i
const EVERY_ITEM = /\b(?:all|both|each|every|these|those|they|prices?|amounts?|costs?|options?|dishes|sab|sabhi|inme|inmein)\b|सभी|इनमें|कीमत/i
const LIST_LINE = /^\s*(?:[-•|]|\d+[.)])\s|^\s{2,}\S/
const CLAUSE_BREAK = /(\s*[,;]\s+(?:(?:and|but|so|aur)\s+)?|\s+(?:and|but|aur|lekin|और)\s+)/i

/**
 * Corrects "all include the ₹30 delivery fee" when the reply shows a dish at its menu price, which never does.
 * Only the claim goes: a dish, a price or an allergen in the same sentence stays. Totals may say it.
 */
export function correctDeliveryClaim(reply: string, dishes: Array<{ name: string; pricePaise: number }>, language: ReplyLanguage): string {
  const note = {
    English: 'Menu prices are before the ₹30 delivery fee.',
    Hinglish: 'Menu price mein ₹30 delivery fee shaamil nahi hai.',
    Hindi: 'मेन्यू कीमत में ₹30 डिलीवरी शुल्क शामिल नहीं है।',
  }[language]

  // Every dish the reply names, with the menu prices it can have and the amounts shown beside it.
  const mentions: Array<{ at: number; end: number; prices: number[] }> = []
  for (const bare of [...new Set(dishes.map((dish) => bareName(dish.name)))].sort((a, b) => b.length - a.length)) {
    const words = bare.match(/[\p{L}\p{M}\p{N}]+/gu)
    if (!words) continue
    for (const match of reply.matchAll(new RegExp(String.raw`(?<![\p{L}\p{N}])${words.join(String.raw`[^\p{L}\p{N}₹]{1,4}`)}(?![\p{L}\p{M}\p{N}])`, 'giu'))) {
      const [at, end] = [match.index, match.index + match[0].length]
      if (mentions.some((m) => at < m.end && end > m.at)) continue
      const same = dishes.filter((dish) => bareName(dish.name) === bare)
      const size = /^[^\p{L}\p{N}₹]{0,4}(Regular|Large|Special|Combo)\b/iu.exec(reply.slice(end))?.[1]?.toLowerCase()
      const sized = same.filter((dish) => size && dish.name.toLowerCase().endsWith(`(${size})`))
      mentions.push({ at, end, prices: (sized.length > 0 ? sized : same).map((dish) => dish.pricePaise) })
    }
  }
  mentions.sort((a, b) => a.at - b.at)
  const menuPrices = new Set(mentions.flatMap((m) => m.prices))
  const showsMenuPrice = mentions.some((m, i) => {
    const beside = amountsIn(reply.slice(m.end, mentions[i + 1]?.at))
    return beside.some((amount) => m.prices.includes(amount) && !beside.includes(amount + DELIVERY_FEE_PAISE))
  })
  /** The amounts a text states, leaving out the fee itself and limits such as "under ₹400". */
  const stated = (text: string) => [...text.matchAll(RUPEES)]
    .filter((m) => !UP_TO_BEFORE.test(text.slice(0, m.index)) && !RANGE_AFTER.test(text.slice(m.index + m[0].length)))
    .flatMap((m) => amountsIn(m[0])).filter((amount) => amount !== DELIVERY_FEE_PAISE)
  const claimIn = (text: string) => {
    const match = DELIVERY_INCLUDED.exec(text)
    return match && !NOT_BEFORE.test(text.slice(0, match.index)) && !NOT_AFTER.test(text.slice(match.index + match[0].length)) ? match : null
  }

  // A sentence that also gives a total ("₹272, or ₹302 with delivery") is right.
  const namedAtMenuPrice = dishes.some((dish) => reply.includes(dish.name) && amountsIn(reply).includes(dish.pricePaise))
  const beforeDelivery = new Set([DELIVERY_FEE_PAISE, ...dishes.map((dish) => dish.pricePaise)])
  const callsPricesInclusive = (sentence: string) => namedAtMenuPrice && PRICES_WITH_DELIVERY.test(sentence) && !PRICES_WITHOUT_DELIVERY.test(sentence) &&
    amountsIn(sentence).every((amount) => beforeDelivery.has(amount))
  const isWrong = (sentence: string, before: string) => {
    if (callsPricesInclusive(sentence)) return true
    const claim = claimIn(sentence)
    if (!claim || menuPrices.size === 0) return false
    if (SPEAKS_OF_LIMIT.test(sentence.slice(0, claim.index)) && !STATES_IT.test(claim[0])) return false
    // Before the prices, or beside none ("extra with the delivery fee"), these words do not describe one.
    if (ADDS_IT.test(claim[0]) && !/[\p{L}\p{N}]/u.test(sentence.slice(0, claim.index))) return false
    const own = stated(sentence)
    if (own.length > 0) return own.every((amount) => menuPrices.has(amount))
    if (!showsMenuPrice || /[?？]\W*$/.test(sentence)) return false
    if (/^\s*with\s+(?!free)/i.test(claim[0]) && !EVERY_ITEM.test(sentence)) return false
    if (EVERY_ITEM.test(sentence) && !/\btotals?\b/i.test(sentence)) return true
    // "The total is ₹302. Delivery is already included." is about the amount before it.
    const last = stated(before).at(-1)
    return last === undefined || menuPrices.has(last)
  }
  /** The sentence without its claim, or '' when it said nothing else. */
  const withoutClaim = (sentence: string) => {
    const ending = /[.!?:।]*[*_]*$/.exec(sentence)![0]
    let body = sentence.slice(0, sentence.length - ending.length)
    // "(prices include delivery)"
    body = body.replace(/\s*\(([^()]*)\)/g, (all, inner: string) => (claimIn(inner) && stated(inner).length === 0 && !CLAUSE_BREAK.test(inner) ? '' : all))
    body = body.replace(/\b(?:all\s+)?(?:taxes|gst)\s+and\s+(?=[^,;]*\bdelivery\b)/i, '')
    const parts = body.split(CLAUSE_BREAK)
    let dropped = false
    let kept = ''
    let subject = ''
    for (let i = 0; i < parts.length; i += 2) {
      let clause = parts[i]!
      const claim = claimIn(clause)
      if (claim) {
        const rest = clause.slice(0, claim.index).trimEnd() + clause.slice(claim.index + claim[0].length)
        const names = mentions.some((m) => clause.includes(reply.slice(m.at, m.end)))
        if (stated(clause).length === 0 && !names) {
          dropped = true
          if (kept === '') subject = /^\W*(All|Both|These|They|Each)\b/i.exec(clause)?.[1] ?? ''
          continue
        }
        clause = rest
      } else if (dropped && TAXES.test(clause)) continue
      if (kept === '') kept = subject && /^(?:contain|are|come|have|arrive)s?\b/i.test(clause) ? `${subject} ${clause}` : clause
      else kept += parts[i - 1]! + clause
    }
    if (!/[\p{L}\p{N}]/u.test(kept)) return ''
    return (dropped ? kept.replace(/^\p{Ll}/u, (first) => first.toUpperCase()) : kept).trimEnd() + ending
  }

  let [noted, noteAfterList, changed, before] = [false, false, false, '']
  const lines = reply.split('\n').map((line) => {
    const out: string[] = []
    for (const sentence of line.split(/(?<=(?<!\b(?:rs|incl|inc))[.!?।][*_)"”]*)\s+/i)) {
      const wrong = isWrong(sentence, before)
      before += `${sentence}\n`
      if (!wrong) {
        out.push(sentence)
        continue
      }
      changed = true
      const rest = claimIn(sentence) ? withoutClaim(sentence) : ''
      if (rest !== '' && (LIST_LINE.test(line) || /:[*_]*$/.test(rest))) {
        out.push(rest)
        noteAfterList = true
        continue
      }
      const add = noted ? [] : [note]
      noted = true
      // A question stays last.
      out.push(...(rest === '' ? add : /[?？]/.test(rest) ? [...add, rest] : [rest, ...add]))
    }
    return out.join(' ')
  })
  if (!changed) return reply
  if (noteAfterList && !noted) {
    let at = lines.findLastIndex((line) => LIST_LINE.test(line))
    if (at < 0) at = lines.findIndex((line) => /:[*_]*$/.test(line))
    lines.splice(at + 1, 0, '', note)
  }
  return lines.join('\n')
}
