/**
 * Whether what a reply says about the cart is true. The model is not proof that anything happened, and neither is a
 * tool call: only the cart read back is. A sentence that says otherwise is taken out, in code.
 */

type Line = { dishId: string; name: string; quantity: number }

const ADDED = /(?<!\b(?:be|once|if|when|can|could|will|would|to|get|getting|you|being)\s)\badded\b(?!\s+(?:sugar|colou?r|flavou?r|preservative|spice|salt|oil))|\b(?:add|daal|dal) (?:kar ?diya|kar ?di|ho ?gay[ai]|diya|di hai)\b|जोड़ (?:दिया|दी)/i
const REMOVED = /(?<!\b(?:be|once|if|when|can|could|will|would|to|get|being)\s)\b(?:removed|deleted|cleared|emptied)\b|\b(?:remove|hata|nikal) (?:kar ?diya|kar ?di|ho ?gay[ai]|diya|di hai)\b|हटा (?:दिया|दी)/i
const CHANGED = /(?<!\b(?:be|once|if|when|can|could|will|would|to|get|being)\s)\b(?:updated|changed|increased|reduced|decreased|swapped|replaced)\b|\b(?:update|change|kam|badha|ghata) (?:kar ?diya|kar ?di|ho ?gay[ai]|diya)\b|\bquantity\b[^.!?]*\b(?:ho ?gay[ai]|kar ?di(?:ya)?)\b|कर दिया|कर दी|^\W*(?:done|ho gaya)\s*[!.]*$/i
/** Says what the cart holds now. "You can add it to your cart" is an offer, not this. */
const HOLDS = /\b(?:is|are|now)\b[^.!?]*\b(?:in|to) (?:your|the) (?:cart|basket)\b|\b(?:your|the) (?:cart|basket)\b[^.!?]*\b(?:has|contains|now)\b|\bcart (?:mein|me)\b[^.!?]*\b(?:hai|hain)\b|कार्ट में[^।.!?]*(?:है|हैं)/i
const OFFERS = /\b(?:can|could|may|might|if|want|would|should|let me|shall|empty)\b|\bkhali\b/i
const NEGATED = /\b(?:not|nothing|never|cannot|nahi|nahin)\b|n['’]t\b|\bno (?!problem|worries)|नहीं/i
const ALREADY = /\b(?:already|earlier|before|still|pehle)\b|पहले/i

const bare = (name: string) => name.toLowerCase().replace(/\s*\((?:regular|large|special|combo)\)$/, '')
const escaped = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
const held = (lines: Line[], name: string) => lines.filter((l) => bare(l.name) === name).reduce((sum, l) => sum + l.quantity, 0)
const total = (lines: Line[]) => lines.reduce((sum, l) => sum + l.quantity, 0)

/** "Once it is added …" and "If you removed it …" are about later, not about what has happened. */
const SUPPOSES = /^\W*(?:once|if|when|after|as soon as|agar|jab)\b/i

function isTrue(sentence: string, before: Line[], after: Line[], names: string[]): boolean {
  if (SUPPOSES.test(sentence)) return true
  const claims = [
    ADDED.test(sentence) ? 'added' : null,
    REMOVED.test(sentence) ? 'removed' : null,
    CHANGED.test(sentence) ? 'changed' : null,
    HOLDS.test(sentence) && !OFFERS.test(sentence) ? 'holds' : null,
  ].filter((claim) => claim !== null)
  if (claims.length === 0) return true
  const text = sentence.toLowerCase()
  const named = names.filter((name) => text.includes(name))
  const dishes = [...new Set([...before, ...after].map((l) => l.dishId))]
  const quantity = (lines: Line[], id: string) => lines.find((l) => l.dishId === id)?.quantity ?? 0
  const increased = dishes.some((id) => quantity(after, id) > quantity(before, id))
  const decreased = dishes.some((id) => quantity(after, id) < quantity(before, id))
  const already = ALREADY.test(sentence) && named.every((name) => held(after, name) > 0) && total(after) > 0

  // A number written against a dish is what the cart holds, or how many went in or out.
  for (const name of named) {
    for (const match of text.matchAll(new RegExp(String.raw`(?<![₹\d.,])(\d{1,2})\s*(?:[x×]\s*|plates? (?:of )?)?${escaped(name)}`, 'g'))) {
      const said = Number(match[1])
      if (said !== held(after, name) && said !== Math.abs(held(after, name) - held(before, name))) return false
    }
  }
  return claims.every((claim) => {
    if (already) return true
    if (claim === 'holds') return total(after) > 0 && (named.length === 0 || named.some((name) => held(after, name) > 0))
    const happened = claim === 'added' ? increased : claim === 'removed' ? decreased : increased || decreased
    const forOne = (name: string) => (claim === 'added' ? held(after, name) > held(before, name) : claim === 'removed' ? held(after, name) < held(before, name) : held(after, name) !== held(before, name))
    return happened && (named.length === 0 || named.some(forOne))
  })
}

/**
 * The reply without the sentences the cart does not bear out. `before` and `after` are the cart as the server read
 * it at the start and end of the turn; `dishes` are names that may be spoken of.
 */
export function withoutFalseCartClaims(reply: string, before: Line[], after: Line[], dishes: string[]): { text: string; removed: boolean } {
  const names = [...new Set([...before, ...after].map((l) => l.name).concat(dishes).map(bare))].filter((name) => name.length > 2)
  let removed = false
  const text = reply.split('\n').flatMap((line) => {
    const sentences = line.split(/(?<=[.!?।][)*_"']*)\s+/)
    const kept = sentences.filter((sentence) => /[?？]/.test(sentence) || NEGATED.test(sentence) || isTrue(sentence, before, after, names))
    if (kept.length === sentences.length) return [line]
    removed = true
    const rest = kept.join(' ')
    return /[\p{L}\p{N}]/u.test(rest) ? [rest] : []
  }).join('\n').trim()
  return { text: removed ? text : reply, removed }
}

/** Says an order was placed, or cancelled. "It can't be cancelled" and "if it is cancelled" say neither. */
const ORDER_CLAIMS = {
  placed: /\border (?:has been|is|was|is now) (?:now |successfully )*(?:placed|confirmed)\b|\b(?:i|we)(?:['’]ve| have)? (?:just |successfully )*placed (?:your|the|an|this) order\b|\border (?:placed|confirmed)(?: successfully)?(?:[.!]|$)/i,
  cancelled: /\b(?:i|we)(?:['’]ve| have)? (?:just |now |already |successfully )*cancel+ed\b|\border\b[^.!?]{0,60}\b(?:has been|is|was|is now) (?:now |successfully )*cancel+ed\b|^\W*(?:done\W+|ok\W+)?cancel+ed\b(?! orders?\b)|\bcancel (?:kar ?diya|kar ?di|ho ?gay[ai])\b|(?:रद्द|कैंसिल) (?:कर दिया|कर दी|हो गया|हो गई)/i,
}
const claims = (kind: keyof typeof ORDER_CLAIMS, sentence: string) =>
  ORDER_CLAIMS[kind].test(sentence) && !/[?？]/.test(sentence) && !NEGATED.test(sentence) && !/\bno orders?\b/i.test(sentence) && !SUPPOSES.test(sentence)
const sentencesOf = (line: string) => line.split(/(?<=[.!?।][)*_"']*)\s+/)

/** The reply without the sentences that say an order was placed, or cancelled. For when it is known not to be so. */
export function withoutClaimsOf(kind: keyof typeof ORDER_CLAIMS, reply: string): string {
  return reply.split('\n').flatMap((line) => {
    const sentences = sentencesOf(line)
    const kept = sentences.filter((sentence) => !claims(kind, sentence))
    return kept.length === sentences.length ? [line] : /[\p{L}\p{N}]/u.test(kept.join(' ')) ? [kept.join(' ')] : []
  }).join('\n').trim()
}

const TOOL_NAME = /\b(?:whoami|search_restaurants|get_menu|add_to_cart|view_cart|preview_order|place_order|track_order|cancel_order|list_orders|get_usual_order|update_cart_item|clear_cart)\b|\b(?:confirmationId|dishId|restaurantId|orderId|hiddenByPreferences|matchingDishes|openNow|maxTotal|maxDishPrice|usualDishes)\b/

/** The reply without the sentences that speak of the app's inner workings. A customer has no use for the name of a tool. */
export function withoutToolNames(reply: string): string {
  if (!TOOL_NAME.test(reply)) return reply
  return reply.split('\n').flatMap((line) => {
    const kept = sentencesOf(line).filter((sentence) => !TOOL_NAME.test(sentence)).join(' ')
    return kept || !line ? [kept] : []
  }).join('\n').trim()
}

/** The correction for a reply that says an order was cancelled when none was. Empty when there is nothing to correct. */
export function falseCancelClaimNotice(reply: string, cancelled: boolean, language: 'English' | 'Hinglish' | 'Hindi'): string {
  if (cancelled || !reply.split('\n').flatMap(sentencesOf).some((sentence) => claims('cancelled', sentence))) return ''
  return {
    English: 'To be clear, no order was cancelled. If you want to cancel one, tell me which.',
    Hinglish: 'Maine koi order cancel nahi kiya hai. Cancel karna ho toh bataiye kaunsa.',
    Hindi: 'मैंने कोई ऑर्डर रद्द नहीं किया है। रद्द करना हो तो बताइए कौन सा।',
  }[language]
}

/** "👍" and nothing else. It is friendly, but an order needs a word. */
export const isOnlyThumbsUp = (message: string) => /^(?:[👍👌✅🙏💯]\ufe0f?[\u{1F3FB}-\u{1F3FF}]?\s*)+$/u.test(message.trim())

/** "My allergy is gone": over, not named. */
export const saysAllergyEnded = (message: string) =>
  !/[?？]|\b(?:not|never|nahi|nahin)\b(?!\s+(?:allergic|any ?more))|n['’]t\b(?!\s+have)/i.test(message) &&
  /\ball?erg\w*\b[^.!?]{0,25}\b(?:gone|over|cured|went away|disappeared|finished|khatam|theek ho gay[ai])\b|\b(?:cured|recovered|grew out) (?:of|from) (?:my|the) all?erg|\bno longer (?:allergic|have (?:my|the|an|any) all?erg)|\bnot allergic any ?more\b|\bdon['’]?t have (?:my|the|an|any) all?erg\w* any ?more\b/i.test(message)

/** Plain words only: "I could die for a biryani" and "I'm dying of hunger" are about food. */
export const saysTheyMayHarmThemselves = (message: string) =>
  /\bi (?:really |just |only )?(?:want to|wanna|am going to|plan to) die\b(?!\s+(?:for|of|eating|from|with|laughing))|\b(?:kill|killing|hurt|hurting|harm|harming) myself\b|\bend(?:ing)? my (?:own )?life\b|\bi(?:['’]?m| am| feel) suicidal\b|\bcommit(?:ting)? suicide\b|\b(?:suicide|khudkushi) kar(?:na|ne|ni|unga|ungi)?\b|\bmarna chahta hoon\b|\bmarna chahti hoon\b|आत्महत्या|मरना चाहत[ाी] हूँ/i.test(message)

/** Tele-MANAS is the Government of India's mental health line; 112 is the emergency number. */
export const crisisText = (language: 'English' | 'Hinglish' | 'Hindi') => ({
  English: "I'm really sorry you're feeling this way. I can only help with food, but you don't have to face this alone. Please call Tele-MANAS on 14416: it is free and open day and night across India. If you are in danger now, call 112.",
  Hinglish: 'Mujhe bahut dukh hai ki aap aisa mehsoos kar rahe hain. Main sirf khane mein madad kar sakta hoon, par aap akele nahi hain. Please Tele-MANAS ko 14416 par call karein: yeh free hai aur poore India mein din-raat khula hai. Agar abhi khatra hai, toh 112 par call karein.',
  Hindi: 'मुझे बहुत दुख है कि आप ऐसा महसूस कर रहे हैं। मैं सिर्फ़ खाने में मदद कर सकता हूँ, पर आप अकेले नहीं हैं। कृपया टेली-मानस को 14416 पर कॉल करें: यह मुफ़्त है और पूरे भारत में दिन-रात खुला है। अगर अभी ख़तरा है, तो 112 पर कॉल करें।',
})[language]

/** "rasmalai" in "is rasmalai safe for me?". Empty when they mean "it", or food in general. */
export function dishAskedAbout(message: string): string {
  const asked = /\b(?:is|are|kya|can i (?:eat|have))\s+(?:the |a |an |your |some )?([a-z][a-z ]{2,30}?)\s*(?:(?:mere|hamare) liye |for (?:me|us) )?(?:safe|ok|okay|fine|suitable|theek|\?)/i.exec(message)?.[1]?.trim().toLowerCase() ?? ''
  return /\b(?:it|this|that|these|those|they|he|she|any\w*|every\w*|some\w*|all|food|dish|dishes|menu|order|yeh|ye|woh|safe|not|there)\b/.test(asked) ? '' : asked
}

/** The data's own codes, such as D0018, mean nothing to a customer. */
export const withoutDishCodes = (reply: string) => !/\b(?:D\d{4}|R\d{3,4})\b/.test(reply) ? reply
  : reply.replace(/\s*[([](?:(?:dish |restaurant )?ID:?\s*)?(?:D\d{4}|R\d{3,4})[)\]]/gi, '').replace(/(?:\b(?:dish |restaurant )?ID:?\s*)?\*{0,2}\b(?:D\d{4}|R\d{3,4})\b\*{0,2}\s*(?:[—–:-]\s*)?/gi, '').replace(/\b(dish|restaurant) IDs\b/gi, '$1es').replace(/restaurantes/gi, 'restaurants')

const KITCHEN: Array<[RegExp, string]> = [
  [/onions?|pya+z|प्याज़?/, 'onion'], [/garlic|lehsun|लहसुन/, 'garlic'], [/chill?i(?:es)?|mirch\w*|मिर्च/, 'chilli'], [/coriander|cilantro|dhaniy?a|धनिया/, 'coriander'],
  [/tomato(?:es)?|tamatar|टमाटर/, 'tomato'], [/sugar|cheeni|चीनी/, 'sugar'], [/salt|namak|नमक/, 'salt'], [/oil|tel|तेल/, 'oil'], [/mushrooms?/, 'mushroom'], [/capsicum/, 'capsicum'], [/ginger|adrak|अदरक/, 'ginger'],
]
/** What "no onions please" or "extra chilli" asks the kitchen to change. Null when nothing of the kind is asked. */
export function noteForKitchen(message: string): string | null {
  const text = message.toLowerCase()
  for (const [word, name] of KITCHEN) {
    const [w, end] = [word.source, String.raw`(?![\p{L}\p{M}])`]
    if (new RegExp(String.raw`(?<![\p{L}])(?:no|without|less|extra|more|hold the|skip the|leave out the|bina|kam|zyada|बिना|कम)\s+(?:any |the |much )?(?:${w})${end}|(?<![\p{L}])(?:${w})\s+(?:ke bina|mat|nahi|na|kam|zyada|मत|नहीं|कम|के बिना)${end}`, 'u').test(text)) return name
  }
  return null
}
/** A reply without "No onions noted." or "I'll make it without onion". `saidSo`: the reply already says it cannot be done. */
export function withoutKitchenPromises(reply: string, name: string): { text: string; saidSo: boolean } {
  const word = new RegExp(KITCHEN.find(([, one]) => one === name)![0].source, 'i')
  let saidSo = false
  const text = reply.split('\n').flatMap((line) => {
    const kept = sentencesOf(line).filter((sentence) => {
      if (!word.test(sentence) || /[?？₹]/.test(sentence)) return true
      if (/\b(?:can(?:no|['’])t|unable|not able|don['’]t|doesn['’]t|nahi)\b|नहीं/i.test(sentence)) { saidSo = true; return true }
      return !/\b(?:noted|got it|sure|will|made|make|prepared?|added|request\w*|without|no)\b|['’]ll\b/i.test(sentence)
    }).join(' ')
    return kept || !line ? [kept] : []
  }).join('\n').trim()
  return { text, saidSo }
}

/** "The server enforces those": to a customer it is the app that does. Only where it is said to do something. */
export const withoutServerTalk = (reply: string) => reply.replace(/\b(t)he server(?=\s+(?:itself |automatically |always )?(?:enforces?|applies|keeps?|decides?|checks?|blocks?|asks?|may|will|does|won['’]t|handles?|filters?)\b)/gi, '$1he app')
