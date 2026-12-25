/**
 * Reads what a message says about the cart, by fixed rules and without the language model: which quantity a dish
 * should have, and what must NOT happen ("order place mat karna", "koi nayi dish add mat karna").
 * Wording that is not recognised gives nothing, and then the usual rules decide.
 */
const NUMBERS: Record<string, number> = {
  one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10,
  ek: 1, do: 2, teen: 3, char: 4, chaar: 4, paanch: 5, panch: 5, एक: 1, दो: 2, तीन: 3, चार: 4, पांच: 5, पाँच: 5,
}
const START = String.raw`(?<![\p{L}\p{M}\p{N}₹.,])`
const END = String.raw`(?![\p{L}\p{M}\p{N}]|[.,]\d)`
/** "Do" is two only before a verb or a plate, and never the end of "kar do" or "hata do". */
const DO = String.raw`do(?=\s+(?:kar|rakh|plates?|aur|more|kam)(?![\p{L}]))`
const N = String.raw`${START}(\d{1,2}|one|two|three|four|five|six|seven|eight|nine|ten|ek|teen|char|chaar|paanch|panch|(?<!\b(?:kar|kr|de|hata|daal|dal|laga|rakh|nikal|nikaal|bata|dikha|mangwa|manga|bhej|badha|ghata|jod)\s)${DO}|एक|(?<!(?:कर|हटा|डाल|जोड़|बढ़ा|रख|बता|दिखा)\s)दो|तीन|चार|पांच|पाँच)${END}`
const re = (source: string) => new RegExp(source, 'iu')
const QUANTITY = String.raw`(?:quantity|quantities|qty|matra|मात्रा|क्वांटिटी|क्वान्टिटी)`
const DOES = String.raw`(?:kar|kardo|kardijiye|karo|karna|karni|karein|kariye|kijiye|rakh|rakho|rakhna|rakhni|rakhiye|कर|करो|करना|करें|रख|रखो|रखना)`
const TAIL = String.raw`(?:\s+(?:please|pls|plz|now|only|instead|total|plates?|of (?:it|them|those|these)|ji|bhai|yaar))*$`

const SETS = [
  re(String.raw`${QUANTITY}(?:\s+(?:ko|ab|abhi|now|to|sirf|only|just|bas|wapas|back|phir se|wahi|को|अब|सिर्फ|सिर्फ़))*\s+${N}(?!\s+(?:se|more|less|kam|zyada|से)(?![\p{L}]))`),
  re(String.raw`^(?:.*\s)?(?:set|make|change|update|increase|reduce|decrease|raise|lower|bring|keep|put|drop)\s+(?:\S+\s+){0,7}?to\s+(?:only\s+|just\s+)?${N}${TAIL}`),
  re(String.raw`^(?:.*\s)?(?:make|keep)\s+(?:(?!(?:to|for|at|by|under|below|within|around|in|serve)\s)\S+\s+){0,5}?${N}${TAIL}`),
  re(String.raw`${N}\s+(?:(?:plates?|pieces?|${QUANTITY}|hi|sirf|bas|ही|प्लेट)\s+){0,2}${DOES}(?![\p{L}\p{M}])`),
]
const NOT_COUNTED = String.raw`(?!\s+(?:\p{L}+\s+)?(?:options?|dish|dishes|restaurants?|places?|times?|baar|bar|questions?|things?|cheez|suggestions?|ideas?|minutes?|min|orders?|people|log)(?![\p{L}]))`
const MORES = [re(String.raw`${N}\s+more(?![\p{L}])${NOT_COUNTED}`), re(String.raw`(?:increase|raise)\s+(?:\S+\s+){0,5}?by\s+${N}`), re(String.raw`${N}\s+(?:extra|zyada|badha|badhao)(?![\p{L}])${NOT_COUNTED}`)]
const FEWER = [
  re(String.raw`${N}\s+(?:plates?\s+)?(?:less|fewer|kam|ghata|ghatao|hata|hatao|nikal|nikaal|कम|हटा|घटा)(?![\p{L}\p{M}])${NOT_COUNTED}`),
  re(String.raw`(?:reduce|decrease|lower)\s+(?:\S+\s+){0,5}?by\s+${N}`),
  re(String.raw`(?:remove|take (?:out|off|away))\s+(?:only\s+|just\s+)?${N}(?:\s+(?:of\s+)?(?:it|them|those|these|plates?))?${TAIL}`),
]
const numberIn = (match: RegExpExecArray) => NUMBERS[match[1]!.toLowerCase()] ?? Number(match[1])

/** Numbers about something else, questions, and statements of how things are now. */
const ABOUT_OTHER = /₹|(?<![\p{L}\p{M}])(?:rs|rupees?|rupaye|budget|limit|price|spice|spicy|mirch|teekha|rating|stars?|address|minutes?|min|km|people|persons?|log|guests?|मिर्च|रुपये|बजट)(?![\p{L}\p{M}])/iu
const ASKING = /^(?:(?:so|and|but|hey|hi|genie)\s+)*(?:what|which|where|who|how|why|when|is|are|do (?:you|we|i)|does|did|kya|kyun|should|shall|can i|could i|may i|will|if|agar|क्या|क्यों|अगर)(?![\p{L}\p{M}])/iu
const STATES = /(?<![\p{L}\p{M}])(?:already|pehle se|was|tha|thi|थी|था)(?![\p{L}\p{M}])|\d\s+(?:hi\s+)?(?:hai|hain|है)$/iu
const REFUSES = /(?<![\p{L}\p{M}])(?:mat|nahi|nahin|don'?t|do not|not|never|मत|नहीं)(?![\p{L}\p{M}])/iu

/** "Ek aur" and "2 aur" are one more and two more; any other "aur" joins two requests. */
const tidy = (text: string) => text.toLowerCase().replace(/[’‘]/g, "'").replace(/\s+/g, ' ')
  .replace(new RegExp(String.raw`${N}\s+(?:aur|और)(?=\s|$)`, 'giu'), '$1 more')
  .replace(/(?<![\p{L}])another one(?![\p{L}])/gu, '1 more').trim()
const PARTS = /[,.;:!।\n–—]+(?!\d)|\s-\s|(?<![\p{L}\p{M}])(?:and|then|but|phir|lekin|par|aur|और|फिर|लेकिन)(?![\p{L}\p{M}])/iu

export type QuantityChange = { kind: 'set' | 'more' | 'fewer'; count: number; clause: string }

/** Every quantity change a message asks for, in the order it asks. */
export function quantityChangesIn(message: string): QuantityChange[] {
  return tidy(message).split(/(?<=[?？])/).flatMap((sentence) => {
    const asks = /[?？]$/.test(sentence) && !/^\s*(?:(?:can|could|will|would) you|please)\b/i.test(sentence)
    return asks ? [] : changesIn(sentence.replace(/[?？]/g, ' '))
  })
}
const changesIn = (text: string) => text.split(PARTS).flatMap((part): QuantityChange[] => {
  const clause = part.trim()
  if (!clause || clause.length > 160 || ASKING.test(clause) || ABOUT_OTHER.test(clause) || REFUSES.test(clause) || STATES.test(clause)) return []
  for (const [kind, patterns] of [['more', MORES], ['fewer', FEWER], ['set', SETS]] as const) {
    for (const pattern of patterns) {
      const match = pattern.exec(clause)
      if (match) return [{ kind, count: numberIn(match), clause }]
    }
  }
  return []
})

/** The one change Genie's own question offered, so that a plain yes means exactly that. Null for a choice of two. */
export function quantityOffered(question: string | null): QuantityChange | null {
  if (!question || /(?<![\p{L}\p{M}])(?:or|ya|या)(?![\p{L}\p{M}])/iu.test(question)) return null
  const plain = tidy(question).replace(/[?？*_]/g, ' ').replace(/^\W*(?:(?:to|toh|so|kya|क्या)\s+)+/iu, '')
    .replace(/^(?:(?:shall|should|can|may|could) i|(?:do|would) you (?:want|like)(?: me)?(?: to)?|want me to|(?:main|aap|मैं|आप)(?=\s))\s+/iu, '')
  const found = changesIn(plain)
  return found.length === 1 ? found[0]! : null
}

/** Words of a request that name no dish. Anything else might be a dish that is not in the cart. */
const GRAMMAR = new Set(`a an the my your this that it its them these those of in on to at by for from me i we you want need would like can could will please pls plz just only now then actually instead again back still
  yes yeah yep ok okay sure no haan haa han ji bhai yaar sirf bas ab abhi hi bhi wapas quantity quantities qty matra set make change update increase reduce decrease raise lower bring keep put drop add added remove take out off away
  cart order dish item items plate plates piece pieces more less fewer extra kam zyada existing current same total final one ones two
  kar kr doon dun du dein den karoon karun karu दूँ दूं करूँ kar karo karna karni karein kariye kijiye kardo do de dena dijiye rakh rakho rakhna rakhni rakhiye hata hatao nikal nikaal ghata ghatao badha badhao daal dal dalo daalo chahiye chahta chahti chahte hai hain ho hoon
  isko ise iska iski iske usko use uska uski uske inko unko ye yeh woh wo wahi yahi jo wala wali pehle ko ki ka ke se mein me main mai mere mera meri aap
  मात्रा क्वांटिटी क्वान्टिटी कर करो करना करें रख रखो रखना दो दीजिए को की का के से में मेरे मेरी इसे इसको इसकी उसे कार्ट हाँ हां जी अब अभी सिर्फ सिर्फ़ बस ही भी कम और बढ़ा घटा हटा डाल जोड़ प्लेट डिश चाहिए है`.split(/\s+/))
const namesNothing = (clause: string) => (clause.match(/[\p{L}\p{M}']+/gu) ?? []).every((word) => GRAMMAR.has(word) || word in NUMBERS)
const SIZES = /\b(regular|large|special|combo)\b/i

type InCart = { dishId: string; name: string; quantity: number }
/**
 * The exact quantity each dish in the cart should end this turn with, worked out in the order asked: "ek aur add
 * karo, phir quantity 1 kar do" from one is one. A change that could mean more than one dish is left out.
 */
export function quantitiesWanted(changes: QuantityChange[], items: InCart[], names: (text: string, dish: string) => boolean, most: number): Map<string, number> {
  const wanted = new Map<string, number>()
  let target: InCart | null = null
  for (const { kind, count, clause } of changes) {
    let named = items.filter((item) => names(clause, item.name))
    if (named.length > 1) {
      const size = SIZES.exec(clause)?.[1]?.toLowerCase()
      const exact = named.filter((item) => SIZES.exec(item.name)?.[1]?.toLowerCase() === size)
      if (exact.length === 1) named = exact
    }
    if (named.length === 1) target = named[0]!
    else if (named.length > 1 || !namesNothing(clause)) { target = null; continue } else if (!target && items.length === 1) target = items[0]!
    if (!target) continue
    const now: number = wanted.get(target.dishId) ?? target.quantity
    const next = kind === 'set' ? count : kind === 'more' ? now + count : Math.max(0, now - count)
    if (next <= most) wanted.set(target.dishId, next)
  }
  return wanted
}

const KARNA = String.raw`(?:kar|karo|karna|karni|karein|kariye|kijiye|kijiyega|kariyega|dena)`
/** The whole clause only says not to place the order. It says nothing against changing the cart. */
const NO_ORDER = [
  re(String.raw`^(?:jab tak .{1,80}\s)?(?:(?:abhi|aap|please|plz|filhaal|mera|meri|yeh|ye|is|ise|the|final|naya|koi|bhi|ko|ji|bas|ok|haan)\s+)*(?:order|checkout)\s+(?:(?:ko|abhi|bhi|place|confirm|book|final|submit)\s+)*(?:mat|nahi|nahin|na)\s+(?:(?:place|confirm|book)\s+)?(?:${KARNA})(?:\s+(?:hai|abhi|please|plz|ji|bhai|yaar))*(?:\s+(?:jab tak|bina)\s.*)?$`),
  re(String.raw`^(?:(?:abhi|please|ise|isko)\s+)*(?:place|confirm)\s+(?:mat|nahi|nahin|na)\s+(?:${KARNA})(?:\s+(?:hai|abhi|please))*$`),
  re(String.raw`^(?:(?:please|just|also|so|now|still|you|should|must)\s+)*(?:do not|don'?t|never|without)\s+(?:actually\s+)?(?:plac(?:e|ing)|order(?:ing)?|confirm(?:ing)?|book(?:ing)?|submit(?:ting)?|check(?:ing)? ?out)(?:\s+(?:it|this|that|the|my|an|any|anything|order|orders|yet|now|for|just|right|me|please))*(?:\s+(?:until|till|before|unless|without)\s.*)?$`),
  /^(?:(?:अभी|कृपया|यह|ये|इस|मेरा|को)\s+)*(?:ऑर्डर|आर्डर)(?:\s+(?:को|अभी|प्लेस|कन्फर्म|बुक))*\s+(?:मत|नहीं)\s+(?:प्लेस\s+)?(?:कर\S*)(?:\s+है)?$/u,
]
/** Only says to add nothing besides what was asked for. */
const NO_NEW_DISH = [
  re(String.raw`^(?:(?:please|koi|kuch|kuchh|kisi|bhi|ek|cart|mein|me)\s+)*(?:nayi|naya|naye|nai|new|extra|doosri|dusri|doosra|dusra|other)\s+(?:(?:dish|dishes|item|items|cheez|cheezein|khana|bhi|ko|cart|mein|me)\s+)*(?=.*(?<![\p{L}])(?:mat|nahi|nahin|na)(?![\p{L}]))(?=.*(?<![\p{L}])(?:add|daal\w*|dal\w*|jod\w*)(?![\p{L}])).*$`),
  /^(?:(?:please|just|also|and)\s+)*(?:do not|don'?t|never|without)\s+(?:add|adding|put|putting|include|including)\s+(?:\S+\s+){0,3}?(?:new|else|other|another|extra|more|additional)(?:\s+\S+){0,5}$/u,
  /^(?:(?:please|just|with|add)\s+)*(?:no (?:new|other|extra|additional) (?:dish|dishes|item|items)|nothing (?:else|new))$/u,
  /^(?:(?:कोई|कुछ)\s+)?(?:नई|नयी|नया|नए|और|दूसरी|दूसरा)\s+.{0,30}(?:मत|नहीं)\s+\S+(?:\s+\S+)?$/u,
]
const VERB_BEFORE = /(?<=\b(?:kar ?do|karo|karna|do|dena|dikhao|batao|dikha do|bata do|kijiye|please)) (?=(?:abhi )?(?:order (?:ko )?(?:abhi )?(?:place |confirm )?|place |confirm )(?:mat|nahi|nahin|na) )/g

export type HeldBack = {
  /** The message without the parts that only hold something back. */
  rest: string
  /** They said not to place the order yet. */
  noOrder: boolean
  /** They said not to add any other dish. */
  noNewDish: boolean
}

/** Splits "make it 2, but don't place the order" into what is asked for and what is held back. `text` is lower case. */
export function heldBackIn(text: string): HeldBack {
  const parts = text.replace(/(?<![\p{L}])(?:aur (?:kuch|koi)|(?:kuch|koi) aur)(?![\p{L}])/gu, ', kuch naya').replace(VERB_BEFORE, ', ')
    .split(/([,.;:!?।\n–—]+|\s-\s|(?<![\p{L}\p{M}])(?:and|then|but|phir|lekin|par|aur)(?![\p{L}\p{M}]))/u)
  let [noOrder, noNewDish] = [false, false]
  const rest = parts.map((part, i) => {
    const clause = part.trim()
    if (i % 2 === 1 || !clause || clause.length > 200) return part
    if (NO_ORDER.some((pattern) => pattern.test(clause))) noOrder = true
    else if (NO_NEW_DISH.some((pattern) => pattern.test(clause))) noNewDish = true
    else return part
    return ' '
  }).join('')
  return noOrder || noNewDish ? { rest: rest.replace(/^[\s,.;:!?।–—]+/u, '').replace(/\s+/g, ' ').trim(), noOrder, noNewDish } : { rest: text, noOrder, noNewDish }
}
