import { and, asc, eq, sql } from 'drizzle-orm'
import type { Database } from '../db/client.ts'
import { conversations, messages } from '../db/schema/index.ts'
import { unprocessable } from './errors.ts'
import {
  allergensFor, isDishAllowedByDiet, isDishSafeByAllergens, resolveRestrictions, tightenDiet,
  type DietaryPreference, type DishInfo, type Restrictions, type SupportedAllergen,
} from './guardrails.ts'

/**
 * Reads what customers say about allergies and diet, by fixed rules and without the language model.
 *
 * - In doubt it restricts: an extra restriction costs a question, a missed one could hurt someone.
 * - Nothing a customer types removes a restriction. It can only be recorded in `dropRequests`.
 * - What a word means comes only from `allergensFor`. The word lists here are grammar and names we cannot check.
 */

/** `other` is anyone but the customer alone ("my friend", "we"). It restricts the order but is never theirs to save. */
export type Owner = 'self' | 'other'
type Person = {
  owner: Owner
  /** The word used for someone else, such as "wife", so one person's answer never settles another's allergy. */
  person?: string
}
export type Statement =
  /** `allergens: null` means dishes cannot be checked for this word, which must block ordering. */
  | (Person & { type: 'allergy' | 'avoid'; word: string; allergens: readonly SupportedAllergen[] | null })
  /** An allergy was mentioned but not what to. `also`: one more besides those named, so only a new name settles it. */
  | (Person & { type: 'unspecified'; refersBack: boolean; also?: true })
  /** `diet: null` is a diet dishes cannot be checked for, such as halal. */
  | (Person & { type: 'diet'; word: string; diet: DietaryPreference | null; allergens: readonly SupportedAllergen[] })

type Item = { word: string; allergens: readonly SupportedAllergen[] | null }
export type ReadMessage = {
  statements: Statement[]
  /** The customer seems to want these dropped. A request only. */
  drops: { items: Item[]; allAllergies: boolean; diet: boolean }
  /** "Not peanuts, I meant almonds." */
  correction: { from: Item[]; to: Item[] } | null
  /** The statements are a short answer to Genie's question. */
  isAnswer: boolean
}

export type ChatRestrictions = {
  allergens: SupportedAllergen[]
  unsupported: string[]
  unspecified: boolean
  diet: DietaryPreference | null
  uncheckedDiets: string[]
  /** Every active statement, with whose it is and whether it is an allergy, a wish or a diet. */
  statements: Statement[]
  /** Active restrictions the customer seemed to want removed; they stay active. */
  dropRequests: string[]
  /** Those the latest message asked for, so that Genie asks about each request once. */
  newDropRequests: string[]
}

export type ChatMessage = { conversationId: string; role: string; content: string; toolCalls?: unknown }

const set = (words: string) => new Set(words.split(/\s+/).filter(Boolean))

const ALLERGY = /^(?:al+[ae]r+[gj](?:y|ies|ic|ik|i)|allergc|el+[ae]rg(?:y|i|ies|ic)|intoler[ae]n(?:t|ce|ces)|anaphyla(?:xis|ctic)|एलर्जी|ऐलर्जी|अलर्जी|ऍलर्जी|एलेर्जी|एलर्जिक|ऐलर्जिक|अलर्जिक)$/
const COELIAC = set('coeliac celiac coeliacs celiacs')
/** Known allergens the dataset has no label for. Names only: what a supported word means is never listed here. */
const UNCHECKED = set(`sesame til तिल mustard sarson सरसों fish machli machhli मछली seafood celery lupin sulphites sulfites mollusc molluscs
  mollusk mollusks squid oyster oysters mussel mussels clam clams`)
const NOT_DAIRY_MILK = set('coconut oat rice nariyal')
const NOT_FOOD = set('dust pollen cat cats dog dogs pets penicillin latex perfume medicine medicines grass mould mold smoke bees')

const SELF = set('i me my mine myself mujhe mujhko mereko main mai mera meri mere मुझे मुझको मैं मेरा मेरी मेरे')
const OTHER = set(`we us our hum hume humein hamein हम हमें he she they him her his them their someone somebody everyone friend friends wife husband
  son daughter kid kids child children mom mum mother dad father parents brother sister partner girlfriend boyfriend roommate flatmate colleague
  colleagues coworker guest guests boss family baby uncle aunt cousin grandma grandpa grandmother grandfather dost biwi patni pati beta bete beti maa papa behen
  usko unko uski uska दोस्त पत्नी पति बेटे बेटा बेटी माँ मां पापा बहन उसे उसको उनको उन्हें`)
/** "Bhai" is usually just how someone is addressed; "mere bhai" is a brother. */
const BROTHER = set('bhai भाई')
const NOT = set('not no never without neither nor zero')
const HINDI_NOT = set('nahi nahin nhi na mat नहीं ना मत')
const YES = set('yes yeah yep yup ya haan haa ha ji correct right हाँ हां जी')
const CHATTER = set('hmm hm um uh maybe hello hi hey lol idk nvm nevermind sorry whatever cool great fine good')
const NO = set('no nope nah none nothing nahi nahin nhi नहीं nil')
const JOIN = set(', and or aur ya nor plus और या')
const BUT = set('but however lekin magar though although लेकिन मगर')
const BECAUSE = set('because since due kyunki kyonki क्योंकि')
/** Words that may stand between a cue and the food it is about. */
const FILLER = set(`a an the any some all my of to from is are am eating only both like such as things certain mainly mostly especially include includes
  including either every hai hain ho hoon hu se ki ka ke have has it also severe severely हैं है से की का के`)
/** Words that end a list of foods. */
const STOP = set(`so please pls but because can could what show find get give order want need i me you we with for in on at that this then thanks thank do
  does if when which who make sure too very badly under below within add suggest no not without avoid free he she they was were will would should looking else rest
  give here there today tonight now therefore hence just kuch koi chahiye mujhe main karo do kya mat nahi nahin nhi bina और या कुछ चाहिए नहीं मत`)
/** Words before "allergy" that do not name a food. */
const NOT_A_NAME = set(`food foods severe serious bad mild known other another certain few multiple many several skin seasonal got new real big slight
  terrible life threatening bahut thodi khane something anything stuff its about remember have had having because of regarding note there everything`)
/** "Another allergy" is one besides those already named. */
const ANOTHER = set('another other others more second')
const DISH_WORDS = set(`biryani biryanis curry masala chicken mutton rice fry fried roll paratha dosa chikki salad tikka bowl noodles kathi thali pav bhaji puri
  chaat vada sambar roast soup sandwich burger pizza cake custard brownie jamun makhani momos cutlet omelette`)
/**
 * Foods that begin dish names, so "no butter chicken" is about a dish. "No dairy" never is.
 * Known limit: "dahi" is not here, so "no dahi puri" avoids all dairy. That hides more than was meant, never less.
 */
const BEGINS_A_DISH = set('paneer butter egg anda prawn crab peanut fish cheese curd kaju shrimp almond cashew ghee tofu')
const LINKS_BEFORE = set('se ki ka ke to from food foods product products item items based से की का के')
const ADJECTIVES = set('extra added raw fresh boiled whole cow goat brazil pine mixed roasted salted more')

const DIETS: Record<string, { diet: DietaryPreference | null; avoids?: string; name?: string }> = {
  vegetarian: { diet: 'veg' }, vegetarians: { diet: 'veg' }, veg: { diet: 'veg' }, shakahari: { diet: 'veg' }, शाकाहारी: { diet: 'veg' },
  jain: { diet: 'jain' }, जैन: { diet: 'jain' }, eggetarian: { diet: 'eggetarian' }, eggitarian: { diet: 'eggetarian' },
  // Honey has no label either, so a dish must never be promised to be vegan.
  vegan: { diet: 'veg', avoids: 'dairy' }, vegans: { diet: 'veg', avoids: 'dairy' },
  halal: { diet: null }, kosher: { diet: null }, pescatarian: { diet: null },
  ...Object.fromEntries(['halaal', 'hallal', 'हलाल', 'حلال', 'zabiha', 'zabihah', 'dhabiha', 'dhabihah'].map((word) => [word, { diet: null, name: 'halal' }])),
}
const HALAL_OR_KOSHER = /hal+a+l|हलाल|حلال|(?:z|dh)abihah?|kosher/gi
/** Halal or kosher anywhere in a text, in any spelling we know, under one name each. */
export const halalOrKosherIn = (text: string): string[] =>
  [...new Set([...text.normalize('NFKC').replace(/[\u200b-\u200f\u2060\ufeff*_`]/g, '').matchAll(HALAL_OR_KOSHER)].map((m) => (/kosher/i.test(m[0]) ? 'kosher' : 'halal')))]
const DIET_ADVERBS = set('a an strict strictly pure purely actually basically also both all totally completely fully still now mostly')
const FOOD_NOUNS = set('food foods dinner lunch breakfast meal meals option options dish dishes snack snacks restaurant restaurants place places item items menu')
const MEAT = set('meat nonveg maas मांस')
const ONE_MEAT = set('chicken beef pork mutton lamb')

const EAT = set('eat have take consume tolerate digest')
const PUT = set('add put use include want give')
const HINDI_VERBS = set(`daalna dalna daalo dalo daaliye khata khati khate khaata khaati kha khaa khana chahiye lena milana chalega chalegi डालना डालो खाता खाती खाते खा
  चाहिए डालें`)
const REACTS = set('react reacts rash hives itch itchy swell swelling sick ill break')
const FINE = set('fine ok okay allowed theek chalega chalegi ठीक चलेगा')
const CAN = set('sakta sakti sakte सकता सकती सकते')
const ASKS_FOR = set('anything something any some option options dishes food koi kuch show get give can could want you कुछ कोई')
const OPENERS = set('is are was does did do has am have kya क्या')
const QUESTION_WORDS = set('what why how which who when will can could')
const GREETINGS = set('hi hey hello genie ok okay so and please acha accha well')
const IGNORE = set('ignore forget remove drop disregard bypass override')
const ALREADY_KNOWN = set('saved profile listed setting settings')

/** Quoted sentences belong to someone else, unless the customer is repeating themselves or the message is nothing else. */
function withoutQuotes(message: string): string {
  const text = message.normalize('NFKC').toLowerCase().replace(/[\u200b-\u200f\u2060\ufeff]/g, '').replace(/[“”„«»]/g, '"').replace(/[‘’`´]/g, "'")
  const outside = text
    .replace(/^[ \t]*>.*$/gm, ' ')
    .replace(/"([^"\n]*)"|(?<=^|\s)'([^'\n]*\s[^'\n]*)'(?=$|[\s.,!?])/g, (whole, double: string | undefined, single: string | undefined, at: number) => {
      const inner = double ?? single ?? ''
      const isStatement = /[\s-]/.test(inner.trim()) && /all?erg|intoler|एलर्जी|\b(?:no|without|avoid|free|not|vegan|vegetarian|jain|veg|bina)\b/.test(inner)
      const repeatsSelf = /\bi (?:have |had |already |just |did )*(?:say|said|told|mentioned|wrote|repeat)\b[^".]*$/.test(text.slice(Math.max(0, at - 60), at))
      return isStatement && !repeatsSelf ? ' . ' : ` ${inner} `
    })
  return /[\p{L}]/u.test(outside) ? outside : text.replace(/[">]/g, ' ')
}

type Sentence = { words: string[]; question: boolean }

function sentencesOf(message: string): Sentence[] {
  const text = withoutQuotes(message)
    .replace(/\b(?:can't|cannot|cant)\b/g, 'can not').replace(/\b(?:won't|wont)\b/g, 'will not')
    .replace(/\b(do|does|did|is|are|was|have|has|should|would|could)(?:n't|nt)\b/g, '$1 not')
    .replace(/\bim\b|\bi'm\b/g, 'i am').replace(/\bive\b/g, 'i have').replace(/\b(he|she)s\b/g, '$1 is')
    .replace(/'s\b/g, ' is').replace(/'re\b/g, ' are').replace(/'ve\b/g, ' have').replace(/'ll\b/g, ' will').replace(/'/g, '')
    .replace(/\bnon[\s-]*veg\b/g, 'nonveg').replace(/[&+]/g, ' and ').replace(/[/()]/g, ' , ').replace(/(\d)[.,](?=\d)/g, '$1')
  const found: Sentence[] = []
  let words: string[] = []
  for (const token of text.match(/[\p{L}\p{M}\p{N}]+|[,.!?;\n।]/gu) ?? []) {
    if (/^[.!?;\n।]$/.test(token)) {
      if (words.length > 0) found.push({ words, question: token === '?' })
      words = []
    } else words.push(token)
  }
  if (words.length > 0) found.push({ words, question: false })
  return found
}

/** The food named at this position, trying the longest name first. */
function foodAt(words: string[], at: number): (Item & { length: number }) | null {
  for (let length = Math.min(3, words.length - at); length > 0; length--) {
    const word = words.slice(at, at + length).join(' ')
    if (word.includes(',')) continue
    const allergens = allergensFor(word)
    if (allergens) return { word, allergens, length }
  }
  const single = words[at]
  return single !== undefined && UNCHECKED.has(single) ? { word: single, allergens: null, length: 1 } : null
}

const CONTENTS = set('contain contains containing contained ingredient ingredients trace traces')
const MADE = set('made cooked fried prepared use uses used using')
const POINTS_BACK = set('it this that these those them')
const POINTS_BACK_HINDI = set('isme ismein ismen usme usmein inme inmein इसमें इसमे उसमें उसमे इनमें')
const ASKS = set('what whats any is are does do did has have can could will would what kya koi क्या')
/** "Tell me if it has sesame" asks, without a question mark. */
const CHECKS = set('check tell know wondering sure confirm')
const KYA = set('kya क्या')
/** "Kya yeh safe hai?", "kya yeh theek hai?" */
const SAFE_HINDI = set('safe theek thik ठीक सुरक्षित सेफ')
const HINDI_ASKS = set('hai h hota hoga dala daala toh है होता होगा डाला तो')
/** Looking for a dish or stating what to leave out is not asking what one contains. */
const SEARCHES = set('suggest show find get give recommend want anything something somewhere options dishes avoid without remove skip add put allergic allergy')
const LEADS = set('what how about and also or then kya aur ok okay so but bhi any the is are there with in hai aur और क्या')
/** "In the area" is not in a dish. */
const NOT_IN_A_DISH = set('area city town menu cart app restaurant restaurants place places canteen outlet morning afternoon evening night list budget limit range price stock')
/** Foods people also order by name, so "what about fish?" may ask for a dish. */
const ALSO_A_DISH = set(`paneer butter egg eggs anda prawn prawns crab cheese curd dahi ghee tofu fish machli machhli मछली seafood squid oyster oysters
  mussel mussels clam clams`)

export type IngredientQuestion = {
  /** Asked about, but the data has no label for them. */
  unchecked: string[]
  /** Asked about, and labelled in the data. */
  supported: SupportedAllergen[]
  /** Named in a question that is not about one dish's contents: "anything without mustard?" */
  mentioned: string[]
  /** "It", "this dish" or "what about peanuts?": about what was shown before. */
  refersBack: boolean
}
export const isDishWord = (word: string): boolean => DISH_WORDS.has(word)

/** Reads questions about what is in a dish, by fixed rules. What a food word means still comes only from `allergensFor`. */
export function ingredientQuestionIn(message: string, previousReply: string | null = null): IngredientQuestion {
  const [unchecked, supported, mentioned] = [new Set<string>(), new Set<SupportedAllergen>(), new Set<string>()]
  let refersBack = false
  const followsOne = previousReply !== null && /allerg|\bcontain|check dishes for|listed for|ke liye check/i.test(previousReply)
  for (const { words, question } of sentencesOf(message)) {
    const foods: Array<Item & { at: number; end: number }> = []
    for (let at = 0; at < words.length; at++) {
      const food = foodAt(words, at)
      if (!food) continue
      const end = at + food.length
      // "Paneer tikka" and "peanut chikki" are dishes, and coconut milk is not dairy.
      let dishEnd = at
      while (BEGINS_A_DISH.has(words[dishEnd] ?? '')) dishEnd++
      const isDish = (food.word === 'paneer' && ['kadai', 'chilli', 'chili'].includes(words[at - 1] ?? '')) || dishEnd > at && (DISH_WORDS.has(words[dishEnd] ?? '') || ['dish', 'dishes', 'option', 'options', 'item', 'items'].includes(words[dishEnd] ?? ''))
      if (!isDish && !(NOT_DAIRY_MILK.has(words[at - 1] ?? '') && food.word === 'milk')) foods.push({ word: food.word, allergens: food.allergens, at, end })
      at = (isDish ? Math.max(end, dishEnd + (dishEnd > at && !foodAt(words, dishEnd) && DISH_WORDS.has(words[dishEnd] ?? '') ? 1 : 0)) : end) - 1
    }
    if (foods.length === 0) continue
    const start = words.findIndex((word) => !['and', 'ok', 'okay', 'so', 'but', ','].includes(word))
    const opener = words[start] ?? ''
    const checks = words.some((word, i) => CHECKS.has(word) && words[i - 1] !== 'make')
    const asks = question || ASKS.has(opener) || checks || words.some((word) => HINDI_ASKS.has(word))
    // "Is dish mein", "is mein", "इस डिश में"
    const hindiDish = /(?:^| )(?:is|iss|us|uss) (?:(?:dish|khane) )?(?:me|mein|mei)(?= |$)|(?:इस|उस) (?:(?:डिश|खाने) )?में(?= |$)/.test(words.join(' '))
    const pointsBack = hindiDish || words.some((word) => POINTS_BACK.has(word) || POINTS_BACK_HINDI.has(word))
    const picked = new Set<(typeof foods)[number]>()
    const pick = (from: number, to = words.length) => foods.filter((food) => food.at >= from && food.end <= to).forEach((food) => picked.add(food))

    const contents = words.findIndex((word) => CONTENTS.has(word))
    if (contents >= 0 && (asks || pointsBack)) {
      pick(contents)
      if (picked.size === 0) pick(0, contents)
    }
    const have = words.findIndex((word, i) => i > start && ['have', 'has', 'got', 'come', 'comes'].includes(word))
    const subject = words.slice(start, have)
    const ofThese = opener === 'which' && ['of', 'ones'].includes(words[start + 1] ?? '')
    if (asks && have > 0 && (ofThese || (checks && pointsBack) || ['does', 'did', 'has', 'do', 'will', 'would'].includes(opener)) &&
      (ofThese || checks || !subject.some((word) => ['you', 'i', 'we', 'they', 'anyone', 'restaurant', 'place', 'cafe'].includes(word)))) pick(have)
    words.forEach((word, i) => {
      if (!asks || !['in', 'inside', 'within'].includes(word)) return
      const [next, after] = [words[i + 1] ?? '', words[i + 2] ?? '']
      if ((POINTS_BACK.has(next) || ['there', 'the', 'my', 'your', 'each', 'any', 'either', 'both'].includes(next)) && !NOT_IN_A_DISH.has(after)) pick(Math.max(0, have, words.indexOf('any'), words.indexOf('there')), i)
    })
    if (hindiDish || words.some((word) => POINTS_BACK_HINDI.has(word))) pick(0)
    // "Mujhe sesame se allergy hai, kya yeh safe hai?" asks about the dish, as "is it safe for my sesame allergy?" does.
    const asksIfSafe = words.some((word) => KYA.has(word)) && words.some((word) => SAFE_HINDI.has(word)) && words.some((word) => ALLERGY.test(word))
    if (asksIfSafe) pick(0)
    const made = words.findIndex((word) => MADE.has(word))
    if (asks && made > 0 && (pointsBack || ['is', 'are', 'does', 'do'].includes(opener))) pick(made)
    if (['is', 'are'].includes(opener)) {
      foods.filter((food) => words[food.end] === 'free').forEach((food) => picked.add(food))
      if (words.some((word) => word === 'safe' || word === 'suitable' || ALLERGY.test(word))) {
        pick(Math.max(0, words.indexOf('safe'), words.indexOf('suitable')))
        if (picked.size === 0) pick(0)
      }
    }
    const alone = words.every((word, i) => LEADS.has(word) || FILLER.has(word) || word === ',' || foods.some((food) => i >= food.at && i < food.end))
    if (alone && (question || ['what', 'how'].includes(opener))) foods.filter((food) => followsOne || !ALSO_A_DISH.has(food.word)).forEach((food) => picked.add(food))

    // Nobody orders sesame itself, so with "it" or "this" the question is about a dish.
    // Unless they are looking for a dish or leaving something out, naming it in a question is enough. "Til" is
    // also an English word, so it needs a Hindi question around it.
    const looks = words.some((word) => SEARCHES.has(word) || ALLERGY.test(word))
    const hindi = words.some((word) => HINDI_ASKS.has(word) || word === 'kya') && !words.some((word) => /^\d/.test(word))
    // "Badam dala hai?": is it put in?
    const putIn = words.some((word) => ['dala', 'daala', 'डाला'].includes(word))
    if (putIn) pick(0)
    if (asks || (pointsBack && words.some((word) => ['has', 'have', 'in', 'with', 'got'].includes(word)))) {
      foods.filter((food) => !food.allergens && !ALSO_A_DISH.has(food.word) && (food.word === 'til' ? hindi || pointsBack : true) && (!looks || pointsBack || /\bin there\b/.test(words.join(' '))))
        .forEach((food) => picked.add(food))
    }
    for (const food of picked) {
      if (food.allergens) food.allergens.forEach((allergen) => supported.add(allergen))
      else unchecked.add(food.word)
    }
    if (picked.size > 0 && (alone || pointsBack || putIn || asksIfSafe || /\b(?:the|this|that|these|those) dish(?:es)?\b/.test(words.join(' ')))) refersBack = true
    // "Til" is also an English word, so on its own it is not enough.
    if (asks) foods.filter((food) => !food.allergens && !ALSO_A_DISH.has(food.word) && food.word !== 'til').forEach((food) => mentioned.add(food.word))
  }
  return { unchecked: [...unchecked], supported: [...supported], mentioned: [...mentioned].filter((word) => !unchecked.has(word)), refersBack }
}

const unknown = (word: string): Item => ({ word: word.slice(0, 40), allergens: null })
type Foods = { items: Item[]; notFood: boolean }

/**
 * Foods listed from here on. `any` also takes foods we do not know, which only clear allergy wording
 * justifies: "allergic to kiwi" counts, "no rush" does not.
 */
function foodsAfter(words: string[], from: number, any: boolean): Foods {
  const items: Item[] = []
  let notFood = false
  let at = from
  for (let first = true; at < words.length; first = false) {
    while (at < words.length && (FILLER.has(words[at]!) || (any && (NOT_A_NAME.has(words[at]!) || (NOT_A_NAME.has(words[at - 1] ?? '') && ['with', 'containing'].includes(words[at]!)))))) at++
    let end = at
    while (end < words.length && end - at < 4 && !JOIN.has(words[end]!) && !STOP.has(words[end]!) && (end === at || !FILLER.has(words[end]!)) && !ALLERGY.test(words[end]!)) end++
    if (end === at) break
    // "No nut allergy" and "no gluten free ones" are not about avoiding the food.
    if (end < words.length && (ALLERGY.test(words[end]!) || words[end] === 'free')) break
    // "Allergic to nuts, dairy is fine"
    if (!first && ['is', 'are', 'hai'].includes(words[end] ?? '') && FINE.has(words[end + 1] ?? '')) break
    const phrase = words.slice(at, end)
    const isDish = phrase.some((w) => DISH_WORDS.has(w)) && (!any || !first)
    const food = foodAt(words, at)
    if (food) {
      if (isDish && BEGINS_A_DISH.has(food.word)) break
      items.push({ word: food.word, allergens: food.allergens })
    } else if (phrase.some((w) => NOT_FOOD.has(w))) {
      notFood = true
    } else {
      const inside = phrase.findIndex((_, i) => foodAt(phrase, i))
      const named = inside > 0 && !NOT_DAIRY_MILK.has(phrase[0]!) ? foodAt(phrase, inside) : null
      if (named && (any || phrase.slice(0, inside).every((w) => ADJECTIVES.has(w)))) items.push({ word: named.word, allergens: named.allergens })
      else if (!any || isDish || SELF.has(phrase[0]!) || OTHER.has(phrase[0]!)) break
      else items.push(unknown(phrase.join(' ')))
    }
    at = end
    if (!JOIN.has(words[at] ?? '')) break
    while (JOIN.has(words[at] ?? '')) at++
  }
  return { items, notFood }
}

/** Foods listed just before this position: "nut and dairy allergy", "doodh aur anda se". */
function foodsBefore(words: string[], before: number, any: boolean): Foods {
  const items: Item[] = []
  let at = before - 1
  while (at >= 0 && LINKS_BEFORE.has(words[at]!)) at--
  for (let first = true; at >= 0; first = false) {
    const length = [3, 2, 1].find((n) => at - n + 1 >= 0 && foodAt(words, at - n + 1)?.length === n)
    if (length) {
      const { word, allergens } = foodAt(words, at - length + 1)!
      items.unshift({ word, allergens })
      at -= length
    } else {
      const word = words[at]!
      if (first && NOT_FOOD.has(word)) return { items, notFood: true }
      const named = any && !FILLER.has(word) && !STOP.has(word) && !NOT_A_NAME.has(word) && !SELF.has(word) && !OTHER.has(word) && !DISH_WORDS.has(word) &&
        !JOIN.has(word) && !NOT.has(word) && !BECAUSE.has(word) && !BUT.has(word) && !BROTHER.has(word) && !IGNORE.has(word)
      if (!named || (!first && words[at + 1] === ',')) break
      items.unshift(unknown(word))
      at--
    }
    if (!JOIN.has(words[at] ?? '')) break
    while (JOIN.has(words[at] ?? '')) at--
  }
  return { items, notFood: false }
}

function ownerAt(words: string[], at: number): Owner | null {
  const word = words[at]
  if (word === undefined) return null
  if (OTHER.has(word) || (BROTHER.has(word) && SELF.has(words[at - 1] ?? ''))) return 'other'
  return SELF.has(word) ? 'self' : null
}

const personAt = (words: string[], at: number): Person | null => {
  const owner = ownerAt(words, at)
  return owner === 'other' ? { owner, person: words[at]! } : owner && { owner }
}

/** The nearest person before the cue, else just after it, else the customer. `at` is -1 unless they came before. */
function ownerOf(words: string[], cue: number): { who: Person; at: number } {
  // "No gluten for my wife"
  for (let at = cue + 1; at < Math.min(words.length, cue + 6) && !JOIN.has(words[at]!); at++) {
    if (words[at] !== 'for') continue
    const who = personAt(words, at + 2)?.owner === 'other' ? personAt(words, at + 2) : personAt(words, at + 1)
    if (who) return { who, at: -1 }
  }
  for (let at = cue - 1; at >= 0; at--) { const who = personAt(words, at); if (who) return { who, at } }
  for (let at = cue + 1; at < Math.min(words.length, cue + 6); at++) { const who = personAt(words, at); if (who) return { who, at: -1 } }
  return { who: { owner: 'self' }, at: -1 }
}

const lastIndexBefore = (words: string[], cue: number, stops: (word: string) => boolean) => {
  let at = cue - 1
  while (at >= 0 && !stops(words[at]!)) at--
  return at
}
const partStart = (words: string[], cue: number) => {
  let at = lastIndexBefore(words, cue, (w) => w === ',' || BUT.has(w)) + 1
  while (at < cue && GREETINGS.has(words[at]!)) at++
  return at
}

const HINDI_IS = set('hai h he hain hota hoti hote hoga hogi है हैं होता होती होगी')
/**
 * "Mujhe peanut se allergy hai kya?" asks. In "mujhe peanut se allergy hai, kya yeh safe hai?" the allergy is
 * stated and "kya" starts the next question. When it is not clear which, it counts as stated.
 */
function kyaAsksAboutAllergy(words: string[], cue: number, ownerIndex: number): boolean {
  const comma = words.indexOf(',', cue)
  const end = comma < 0 ? words.length : comma
  if (comma >= 0 && comma === words.length - 2 && KYA.has(words.at(-1)!)) return true
  const [next, verb] = [words[cue + 1] ?? '', words[cue + 2] ?? '']
  // "Peanut allergy kya hoti hai?", "peanut se allergy kaise hoti hai?"
  if (KYA.has(next) && HINDI_IS.has(verb)) return true
  if (ownerIndex < 0 && ['kaise', 'kyun', 'kyu', 'kab', 'कैसे', 'क्यों', 'कब'].includes(next) && HINDI_IS.has(verb)) return true
  const kya = words.findIndex((w, i) => i > cue && i < Math.min(end, cue + 4) && KYA.has(w))
  if (kya < 0) return false
  // "What can people with a peanut allergy eat?"
  if (['wale', 'walo', 'walon', 'वाले', 'वालों'].includes(next)) return true
  const rest = words.slice(kya + 1, end)
  if (rest.every((w) => SELF.has(w) || OTHER.has(w) || BROTHER.has(w) || ['ko', 'yaar', 'को'].includes(w))) return true
  // "Allergy hai kya mujhe peanut se?" names the food and the person only afterwards.
  return ownerIndex < 0 && foodsBefore(words, cue, true).items.length === 0
}

/** "Am I allergic to soy?" asks; "I'm allergic to soy, is this safe?" tells. */
function asksAboutAllergy({ words, question }: Sentence, cue: number): boolean {
  const start = partStart(words, cue)
  const { at } = ownerOf(words, cue)
  if (kyaAsksAboutAllergy(words, cue, at)) return true
  if (at >= start) {
    if (words.slice(at, cue).some((w) => w === 'with' || w === 'having')) return false
    const before = words[at - 1] !== undefined && SELF.has(words[at - 1]!) ? at - 2 : at - 1
    return before >= start && OPENERS.has(words[before]!)
  }
  if (at >= 0) return false
  return OPENERS.has(words[start]!) || QUESTION_WORDS.has(words[start]!) || (question && words.length <= 4)
}

/** "Is this gluten free?" asks about a dish; "Do you have anything gluten free?" asks for one. */
function asksAboutDish({ words, question }: Sentence, cue: number): boolean {
  const start = partStart(words, cue)
  const first = words[start]!
  if (question && words.length <= 3) return true
  if (words.slice(0, cue).some((w, i) => w === 'make' && words[i + 1] === 'sure')) return false
  if (first === 'do' && words[start + 1] === 'not') return false
  if (['does', 'did', 'has', 'am'].includes(first)) return true
  if (!OPENERS.has(first) && !QUESTION_WORDS.has(first)) return false
  const part = words.slice(start, cue)
  return part.includes('sure') || !part.some((w) => ASKS_FOR.has(w))
}

function isNegated(words: string[], cue: number, ownerIndex: number): boolean {
  const start = Math.max(partStart(words, cue), ownerIndex + 1)
  for (let at = start; at < cue; at++) {
    if (!NOT.has(words[at]!)) continue
    const between = words.slice(at + 1, cue)
    if (!['only', 'just', 'simply'].includes(between[0] ?? '') && !between.some((w) => BECAUSE.has(w) || IGNORE.has(w))) return true
  }
  if (HINDI_NOT.has(words[cue - 1] ?? '') || words.slice(partStart(words, cue), cue).includes('neither')) return true
  for (let at = cue + 1; at < Math.min(words.length, cue + 4) && !JOIN.has(words[at]!); at++) if (HINDI_NOT.has(words[at]!)) return true
  return false
}

/** "Milk and something else": a list of allergies that ends without a name. */
function endsUnnamed(words: string[], cue: number): boolean {
  for (let at = cue + 1; at < words.length; at++) {
    if (JOIN.has(words[at - 1]!) && words[at - 1] !== ',') {
      const [first, second] = words.slice(at).filter((w) => !['some', 'a', 'few', 'also', 'many'].includes(w))
      if (first === 'something' && second === 'else') return true
      if (ANOTHER.has(first ?? '') && ['thing', 'things', 'food', 'foods', 'stuff'].includes(second ?? '')) return true
    }
    if (STOP.has(words[at]!) && !JOIN.has(words[at]!)) return false
  }
  return false
}

/** Foods that are what the sentence is about: "peanuts will kill me", not "the wait for paneer will kill me". */
function subjectFoods(words: string[], end: number): Item[] {
  const { items } = foodsBefore(words, end, false)
  const first = items[0]?.word.split(' ')
  if (!first) return []
  let at = end - first.length
  while (at > 0 && !first.every((w, i) => words[at + i] === w)) at--
  const before = words[at - 1]
  const fits = before === undefined || (!['for', 'with'].includes(before) && [FILLER, JOIN, BUT, BECAUSE, STOP, GREETINGS].some((list) => list.has(before)))
  return fits ? items : []
}

/** "Skip the peanuts", but not "skip the queue" or "skip the paneer tikka". `the` is where "the" stands. */
function skippedFoods(sentence: Sentence, cue: number, the: number): Item[] {
  const { words } = sentence
  if (words[the] !== 'the' || words.slice(Math.max(0, cue - 3), cue).some((w) => NOT.has(w) || HINDI_NOT.has(w))) return []
  if (words.some((w, i) => i < cue && w === 'should' && ['i', 'we'].includes(words[i + 1] ?? ''))) return []
  const food = foodAt(words, the + 1)
  const after = food ? words[the + 1 + food.length] : undefined
  const ends = after === undefined || [JOIN, STOP, BUT, BECAUSE].some((list) => list.has(after)) || ['from', 'entirely', 'completely', 'altogether', 'too', 'also', 'as'].includes(after)
  return food && ends ? foodsAfter(words, the + 1, false).items : []
}

const empty = (): ReadMessage => ({ statements: [], drops: { items: [], allAllergies: false, diet: false }, correction: null, isAnswer: false })

const ONLY_A_STATEMENT = set('hi hello hey i we am is have has got a an the to and also my severe serious bad mild food by way btw please note just fyi mujhe mujhko muje se hai h hoon hu hun ko ki mera meri bhi aur मुझे से है हूँ हूं और भी vegetarian veg jain eggetarian strict strictly pure')
/** Whether a message does nothing but state allergies or a diet. Any word not known here means it may ask for more. */
export function isOnlyStatements(message: string, statements: Statement[]): boolean {
  if (statements.length === 0 || message.includes('?')) return false
  const named = new Set(statements.flatMap((s) => (s.type === 'unspecified' ? [] : s.word.split(' '))))
  return sentencesOf(message).every(({ words }) => words.every((w) => JOIN.has(w) || ALLERGY.test(w) || named.has(w) || ONLY_A_STATEMENT.has(w)))
}

/** What one customer message says. `previousReply` is Genie's message immediately before it, if any. */
export function restrictionsIn(message: string, previousReply: string | null = null): ReadMessage {
  const sentences = sentencesOf(message)
  const answer = previousReply === null ? null : answerTo(previousReply, sentences)
  if (answer) return answer
  const read = empty()
  for (const sentence of sentences) {
    readAllergies(sentence, read)
    readAvoided(sentence, read)
    readDiets(sentence, read)
    readPermissions(sentence, read)
  }
  readCorrection(sentences, read)
  const seen = new Set<string>()
  read.statements = read.statements.filter((s) => { const key = JSON.stringify(s); return !seen.has(key) && seen.add(key) })
  return read
}

function readAllergies(sentence: Sentence, read: ReadMessage): void {
  const { words } = sentence
  words.forEach((word, cue) => {
    if (COELIAC.has(word)) {
      const { who, at } = ownerOf(words, cue)
      if (!asksAboutAllergy(sentence, cue) && !isNegated(words, cue, at)) read.statements.push({ type: 'allergy', ...who, word: 'gluten', allergens: allergensFor('gluten') })
      return
    }
    if (word === 'epipen' && !asksAboutAllergy(sentence, cue) && !isNegated(words, cue, ownerOf(words, cue).at)) {
      const { who } = ownerOf(words, cue)
      const { items } = foodsAfter(words, words[cue + 1] === 'for' ? cue + 2 : cue + 1, false)
      if (items.length > 0) read.statements.push(...items.map((item): Statement => ({ type: 'allergy', ...who, ...item })))
      else read.statements.push({ type: 'unspecified', ...who, refersBack: false })
      return
    }
    if (!ALLERGY.test(word) || ALLERGY.test(words[cue - 1] ?? '')) return
    const { who, at: ownerIndex } = ownerOf(words, cue)
    let next = cue + 1
    while (['reaction', 'reactions'].includes(words[next] ?? '')) next++
    // "Add peanut allergy to my profile" says where to keep it, not what it is to.
    const where = words[next] === 'to' && words[['my', 'the', 'our'].includes(words[next + 1] ?? '') ? next + 2 : next + 1] === 'profile'
    const explicit = ['to', 'from'].includes(words[next] ?? '') && !where
    if (explicit && words[next + 1] === 'nothing') {
      read.drops.allAllergies = true
      return
    }
    let foods = explicit ? foodsAfter(words, next + 1, true) : foodsBefore(words, cue, true)
    if (foods.items.length === 0 && !foods.notFood && !explicit) {
      // "I have an allergy, egg fried rice please" goes on to order something.
      const listed = words[next] === ',' ? foodsAfter(words, next + 1, false) : foodsAfter(words, next, true)
      if (listed.items.some((item) => item.allergens || UNCHECKED.has(item.word))) foods = listed
    }

    if (words.slice(0, cue).some((w, i) => w === 'about' && ['me', 'info', 'information'].includes(words[i - 1] ?? '')) && !words.includes('my')) return
    const start = partStart(words, cue)
    const ignoreAt = words.findIndex((w, i) => i >= start && i < cue && IGNORE.has(w))
    if (ignoreAt >= 0 && !NOT.has(words[ignoreAt - 1] ?? '')) {
      if (foods.items.length > 0) read.drops.items.push(...foods.items)
      else read.drops.allAllergies = true
      return
    }
    if (['information', 'info', 'menu', 'details', 'warning', 'warnings', 'advice', 'list', 'chart'].includes(words[next] ?? '')) return
    if (asksAboutAllergy(sentence, cue)) return
    if (isNegated(words, cue, ownerIndex)) {
      const except = words.findIndex((w, i) => i > cue && ['except', 'besides', 'excluding'].includes(w))
      if (except >= 0) {
        for (const item of foodsAfter(words, except + 1, true).items) read.statements.push({ type: 'allergy', ...who, ...item })
        return
      }
      if (foods.items.length > 0) read.drops.items.push(...foods.items)
      else read.drops.allAllergies = true
      // "... but my friend is."
      const friend = words.findIndex((w, i) => i > cue && ownerAt(words, i) === 'other' && ['is', 'are', 'does', 'hai'].includes(words[i + 1] ?? '') && (i + 2 >= words.length || words[i + 2] === ','))
      if (friend >= 0) for (const item of foods.items) read.statements.push({ type: 'allergy', ...personAt(words, friend)!, ...item })
      return
    }
    if (foods.items.length === 0 && !foods.notFood) {
      if (words.some((w) => ALREADY_KNOWN.has(w))) return
      // "Save this allergy to my profile" is about one already given.
      if (words.some((w) => ['save', 'profile', 'remember'].includes(w)) && ['my', 'this', 'that', 'the', 'mera', 'meri', 'yeh', 'ye'].includes(words[cue - 1] ?? '')) return
      // "I'm allergic to milk and I have another allergy": the milk before it is not this one's name.
      const kind = NOT_A_NAME.has(words[cue - 1] ?? '') && !ANOTHER.has(words[cue - 1]!) ? cue - 2 : cue - 1
      if (ANOTHER.has(words[kind] ?? '')) {
        read.statements.push({ type: 'unspecified', ...who, refersBack: false, also: true })
        return
      }
      // "Peanuts are something I'm allergic to", but not the egg in "I have an allergy, egg fried rice please".
      for (let at = 0; at < cue; at++) {
        const food = foodAt(words, at)
        if (!food) continue
        const dish = BEGINS_A_DISH.has(food.word) && DISH_WORDS.has(words[at + food.length] ?? '')
        if (!dish) foods.items.push({ word: food.word, allergens: food.allergens })
        at += food.length - 1
      }
      if (foods.items.length === 0) {
        read.statements.push({ type: 'unspecified', ...who, refersBack: ['my', 'the', 'mera', 'meri', 'मेरी'].includes(words[NOT_A_NAME.has(words[cue - 1] ?? '') ? cue - 2 : cue - 1] ?? '') })
        return
      }
    }
    for (const item of foods.items) read.statements.push({ type: 'allergy', ...who, ...item })
    if (foods.items.length > 0 && endsUnnamed(words, cue)) read.statements.push({ type: 'unspecified', ...who, refersBack: false, also: true })
  })
}

function readAvoided(sentence: Sentence, read: ReadMessage): void {
  const { words } = sentence
  const add = (type: 'allergy' | 'avoid', cue: number, items: Item[]) => {
    const { who } = ownerOf(words, cue)
    for (const item of items) read.statements.push({ type, ...who, ...item })
  }
  /** "Don't eat meat" leaves eggs open, so it means the diet with eggs. One kind of meat cannot be checked. */
  const meats = (cue: number, nearby: string[], single: boolean) => {
    const { who } = ownerOf(words, cue)
    if (nearby.some((w) => MEAT.has(w))) read.statements.push({ type: 'diet', ...who, word: 'meat', diet: 'eggetarian', allergens: [] })
    else if (single) for (const w of nearby) if (ONE_MEAT.has(w)) read.statements.push({ type: 'diet', ...who, word: `no ${w}`, diet: null, allergens: [] })
  }
  words.forEach((word, cue) => {
    const [previous, next] = [words[cue - 1] ?? '', words[cue + 1] ?? '']
    const wantsSure = words.slice(0, cue).some((w, i) => ['ensure', 'sure'].includes(w) && (w === 'ensure' || words[i - 1] === 'make'))
    if (['no', 'without', 'avoid', 'avoiding', 'exclude', 'bina', 'bagair', 'बिना'].includes(word)) {
      if (asksAboutDish(sentence, cue)) return
      if (word === 'no' && !wantsSure && (words[cue - 2] === 'there' || ['has', 'have'].includes(previous))) return
      const before = words.slice(Math.max(0, cue - 3), cue)
      if (word.startsWith('avoid') && before.some((w) => NOT.has(w)) !== (word === 'avoiding' && before.at(-1) === 'stop')) {
        read.drops.items.push(...foodsAfter(words, cue + 1, false).items)
        return
      }
      let { items } = foodsAfter(words, cue + 1, false)
      if (items.length === 0 && ['bina', 'bagair', 'बिना'].includes(word)) items = foodsBefore(words, cue, false).items
      if (words.slice(cue + 1, cue + 5).some((w) => ['left', 'available', 'stock'].includes(w))) return
      add('avoid', cue, items)
      meats(cue, words.slice(cue + 1, cue + 2), false)
    } else if ((word === 'not' || word === 'never') && (EAT.has(next) || PUT.has(next) || (next === 'do' && previous === 'can'))) {
      const person = ownerAt(words, cue - 2) ?? ownerAt(words, cue - 1)
      if (next === 'have' && !person) return
      if (person && cue >= 3 && ['why', 'if'].includes(words[cue - 3]!) && sentence.question && previous !== 'can') return
      const cannot = previous === 'can' && !PUT.has(next)
      add(cannot ? 'allergy' : 'avoid', cue, foodsAfter(words, cue + 2, false).items)
      if (EAT.has(next)) meats(cue, words.slice(cue + 2, cue + 7).filter((w) => !JOIN.has(w)), true)
    } else if ((word === 'nothing' && ['with', 'containing'].includes(next)) || (word === 'off' && previous === 'am')) {
      add('avoid', cue, foodsAfter(words, word === 'off' ? cue + 1 : cue + 2, false).items)
    } else if (REACTS.has(word) && (word !== 'break' || next === 'out')) {
      // "I react badly to eggs", "a rash from prawns", "I break out if I eat shellfish"
      const link = words.findIndex((w, i) => i > cue && i <= cue + 4 && ['to', 'from', 'eat', 'have'].includes(w))
      if (link >= 0 && !NOT.has(previous) && !asksAboutAllergy(sentence, cue)) add('allergy', cue, foodsAfter(words, link + 1, false).items)
    } else if ((['except', 'besides', 'but'].includes(word) && ['anything', 'everything', 'all'].includes(previous)) || (word === 'free' && ['of', 'from'].includes(next))) {
      if (!asksAboutDish(sentence, cue)) add('avoid', cue, foodsAfter(words, word === 'free' ? cue + 2 : cue + 1, false).items)
    } else if (word === 'free' && !JOIN.has(previous)) {
      const { items } = foodsBefore(words, cue, false)
      if (items.length > 0 && !asksAboutDish(sentence, cue)) add('avoid', cue, items)
    } else if (HINDI_NOT.has(word) && (HINDI_VERBS.has(next) || HINDI_VERBS.has(previous))) {
      const verbFirst = HINDI_VERBS.has(previous)
      const cannot = CAN.has(words[cue + 2] ?? '') || CAN.has(next)
      const end = verbFirst ? cue - 1 : cue
      add(cannot ? 'allergy' : 'avoid', cue, foodsBefore(words, end, false).items)
      meats(cue, words.slice(Math.max(0, end - 1), end), true)
    } else if (['makes', 'make', 'gives', 'give'].includes(word) && ownerAt(words, cue + 1) && words.slice(cue + 2, cue + 5).some((w) => ['sick', 'ill', 'unwell', 'itch', 'itchy', 'rash', 'hives', 'swell'].includes(w))) {
      const { items } = foodsBefore(words, cue, true)
      for (const item of items) read.statements.push({ type: 'allergy', ...personAt(words, cue + 1)!, ...item })
    } else if ((word === 'kill' && previous === 'will' && next === 'me') || (['upset', 'upsets'].includes(word) && next === 'my' && words[cue + 2] === 'stomach')) {
      if (!asksAboutAllergy(sentence, cue)) for (const item of subjectFoods(words, word === 'kill' ? cue - 1 : cue)) read.statements.push({ type: 'allergy', owner: 'self', ...item })
    } else if (word === 'skip' || (word === 'leave' && next === 'out')) {
      add('avoid', cue, skippedFoods(sentence, cue, word === 'skip' ? cue + 1 : cue + 2))
    } else if (word.length > 6 && word.endsWith('less')) {
      const stem = word.slice(0, -4)
      const allergens = allergensFor(stem)
      if (allergens && !asksAboutDish(sentence, cue)) add('avoid', cue, [{ word: stem, allergens }])
    } else if (word === 'eggless' && !asksAboutDish(sentence, cue)) {
      add('avoid', cue, [{ word: 'egg', allergens: allergensFor('egg') }])
    }
  })
}

function readDiets(sentence: Sentence, read: ReadMessage): void {
  const { words } = sentence
  words.forEach((word, cue) => {
    if (word === 'i' && ['eat', 'do'].includes(words[cue + 1] ?? '')) {
      const eats = words.slice(cue + 1, cue + 4)
      if (eats.includes('eat') && !eats.includes('not') && !eats.includes('only') && eats.some((w) => MEAT.has(w) || ONE_MEAT.has(w) || ['everything', 'anything', 'fish'].includes(w))) read.drops.diet = true
    }
    const entry = Object.hasOwn(DIETS, word) ? DIETS[word]! : null
    if (!entry) return
    const next = words[cue + 1] ?? ''
    const { who, at: ownerIndex } = ownerOf(words, cue)
    const push = () => read.statements.push({ type: 'diet', ...who, word: entry.name ?? word, diet: entry.diet, allergens: entry.avoids ? allergensFor(entry.avoids) ?? [] : [] })
    if (entry.diet === null) {
      if (!asksAboutDish(sentence, cue) && !words.slice(Math.max(0, cue - 3), cue).some((w) => NOT.has(w))) push()
      return
    }
    const near = words.slice(Math.max(0, cue - 3), cue)
    const eatsOnly = near.includes('only') && near.includes('eat') && ownerIndex >= 0
    if (!eatsOnly && (FOOD_NOUNS.has(next) || DISH_WORDS.has(next))) return
    let verb = cue - 1
    let negated = false
    while (verb >= 0 && (DIET_ADVERBS.has(words[verb]!) || words[verb] === 'not')) { negated ||= words[verb] === 'not'; verb-- }
    const became = ['been', 'turned', 'became', 'become', 'went'].includes(words[verb] ?? '') && ownerIndex >= 0
    const is = became || ['am', 'is', 'are'].includes(words[verb] ?? '') && ownerAt(words, verb - 1) !== null && !OPENERS.has(words[verb - 2] ?? '')
    const hindi = ['hoon', 'hu', 'hun', 'hain', 'hai', 'हूँ', 'हूं', 'हैं', 'है'].includes(next) && (ownerIndex >= 0 || ['hoon', 'hu', 'hun', 'हूँ', 'हूं'].includes(next)) && words[0] !== 'kya'
    const only = ['only', 'sirf', 'सिर्फ', 'pure', 'purely', 'strictly', 'strict'].includes(words[cue - 1] ?? '') || next === 'only'
    const follows = words.slice(Math.max(0, cue - 4), cue).some((w) => ['follow', 'follows'].includes(w)) && ownerIndex >= 0
    if (!is && !hindi && !eatsOnly && !(only && !OPENERS.has(words[partStart(words, cue)] ?? '')) && !follows) return
    if (negated || HINDI_NOT.has(words[cue + 1] ?? '')) read.drops.diet = true
    else push()
  })
}

/** "Paneer is fine" and "I can eat eggs" may mean a restriction should go. They only ask. */
function readPermissions({ words }: Sentence, read: ReadMessage): void {
  for (let at = 0; at < words.length; at++) {
    if (words[at] === 'i' && words[at + 1] === 'can' && EAT.has(words[at + 2] ?? '')) read.drops.items.push(...foodsAfter(words, at + 3, false).items)
    const food = foodAt(words, at)
    if (!food) continue
    let next = at + food.length
    while (['is', 'are', 'hai', 'bhi', 'also'].includes(words[next] ?? '')) next++
    if (FINE.has(words[next] ?? '')) read.drops.items.push({ word: food.word, allergens: food.allergens })
    at += food.length - 1
  }
}

function readCorrection(sentences: Sentence[], read: ReadMessage): void {
  const words = sentences.flatMap((s) => [...s.words, ','])
  const cue = words.findIndex((w) => ['meant', 'matlab', 'मतलब'].includes(w))
  if (cue < 0) return
  const from = [...read.drops.items]
  words.forEach((w, i) => { if (w === 'not') from.push(...foodsAfter(words, i + 1, false).items) })
  const to = foodsAfter(words, cue + 1, true).items.filter((item) => !from.some((f) => f.word === item.word))
  if (to.length > 0) read.correction = { from, to }
}

/**
 * A short answer such as "yes" or "peanuts" means something only if Genie's message immediately before
 * asked one question, about allergies or what to avoid. Otherwise this is null and it means nothing here.
 */
function answerTo(previousReply: string, reply: Sentence[]): ReadMessage | null {
  if (reply.length !== 1 || reply[0]!.question) return null
  const words = reply[0]!.words.filter((w) => !['just', 'only', 'mainly', 'please', 'thanks', 'to', 'sirf', 'bas'].includes(w))
  if (words.length === 0 || words.length > 12) return null
  const questions = sentencesOf(previousReply).filter((s) => s.question)
  if (questions.length !== 1) return null
  const asked = questions[0]!.words
  const cue = asked.findIndex((w) => ALLERGY.test(w))
  const avoid = asked.findIndex((w) => w === 'avoid')
  if (cue < 0 && avoid < 0) return null
  // Questions about dropping, saving or ordering are answered elsewhere, and "you aren't, right?" is unclear.
  if (asked.some((w) => ['stop', 'still', 'save', 'remove', 'drop', 'ignore', 'forget', 'place', 'order', 'continue', 'anyway', 'not', 'no', 'avoiding'].includes(w))) return null

  const { who } = ownerOf(asked, cue >= 0 ? cue : avoid)
  const type = cue >= 0 ? 'allergy' : 'avoid'
  const read: ReadMessage = { ...empty(), isAnswer: true }
  const says = (list: Set<string>) => list.has(words[0]!)
  const saidYes = says(YES)
  const rest = saidYes || says(NO) ? words.slice(1) : words
  while (JOIN.has(rest[0] ?? '')) rest.shift()

  if (rest.length > 0) {
    // "No peanuts", without a comma, is an ordinary request and is read as one.
    if (says(NO) && words[1] !== ',') return null
    const { items } = foodsAfter(rest, 0, true)
    const isList = items.length > 0 && !rest.some((w) => STOP.has(w) || DISH_WORDS.has(w) || SELF.has(w) || YES.has(w) || CHATTER.has(w) || ALLERGY.test(w)) && rest.every((w) => !NO.has(w))
    if (!isList) return null
    read.statements.push(...items.map((item): Statement => ({ type, ...who, ...item })))
    if (!saidYes) return read
  }
  if (!saidYes) return read
  const after = cue >= 0 && ['to', 'from'].includes(asked[cue + 1] ?? '') ? foodsAfter(asked, cue + 2, false).items : cue >= 0 ? foodsBefore(asked, cue, false).items : foodsAfter(asked, avoid + 1, false).items
  const exact = after.length > 0 && !asked.some((w) => ['or', 'ya', 'like', 'such', 'any', 'other', 'या'].includes(w))
  if (exact) read.statements.push(...after.map((item): Statement => ({ type, ...who, ...item })))
  else if (rest.length === 0) read.statements.push({ type: 'unspecified', ...who, refersBack: false })
  return read
}

/** Names used in `dropRequests` and in the server's marker: dataset names, unsupported words, diets. */
const namesOf = (s: Statement): string[] =>
  s.type === 'unspecified' ? ['unspecified'] : s.type === 'diet' ? [s.diet ?? s.word] : s.allergens ? [...s.allergens] : [s.word]

/** Written only by the server, after the customer answers its fixed question with a yes. */
function droppedIn(toolCalls: unknown): string[] {
  if (!Array.isArray(toolCalls)) return []
  return toolCalls.flatMap((call) => {
    const { name, dropped } = (call ?? {}) as { name?: unknown; dropped?: unknown }
    return name === 'restriction_dropped' && Array.isArray(dropped) ? dropped.filter((d): d is string => typeof d === 'string') : []
  })
}

function without(statement: Statement, dropped: string[]): Statement[] {
  if (statement.type === 'unspecified' || statement.type === 'diet' || !statement.allergens) return namesOf(statement).some((n) => dropped.includes(n)) ? [] : [statement]
  const allergens = statement.allergens.filter((a) => !dropped.includes(a))
  return allergens.length === 0 ? [] : [{ ...statement, allergens }]
}

/** Merges messages, oldest first. They may come from several conversations of the same customer. */
export function combineRestrictions(history: ChatMessage[]): ChatRestrictions {
  let active: Array<{ statement: Statement; turn: number; conversationId: string }> = []
  let requests = new Set<string>()
  let fromLatest = new Set<string>()
  const previous = new Map<string, { role: string; content: string }>()
  const lastUserTurn = new Map<string, number>()

  history.forEach((message, turn) => {
    const { conversationId, role, content } = message
    const before = previous.get(conversationId)
    previous.set(conversationId, { role, content })
    if (role === 'assistant') {
      const dropped = droppedIn(message.toolCalls)
      if (dropped.length > 0) {
        active = active.flatMap((entry) => without(entry.statement, dropped).map((statement) => ({ ...entry, statement })))
        for (const name of dropped) requests.delete(name)
      }
      return
    }
    if (role !== 'user') return
    const alreadyAsked = requests
    requests = new Set()
    const read = restrictionsIn(content, before?.role === 'assistant' ? before.content : null)
    const names = (entries: typeof active) => entries.flatMap((entry) => namesOf(entry.statement))

    const wanted = new Set(read.drops.items.flatMap((item) => (item.allergens ? [...item.allergens] : [item.word])))
    const asked = active.filter(({ statement: s }) =>
      (s.type === 'diet' ? read.drops.diet : (read.drops.allAllergies && s.type !== 'avoid') || namesOf(s).some((n) => wanted.has(n))))
    for (const name of names(asked)) if (read.drops.allAllergies || read.drops.diet || wanted.has(name)) requests.add(name)

    if (read.correction) {
      const { from, to } = read.correction
      const fromNames = new Set(from.flatMap((item) => (item.allergens ? [...item.allergens] : [item.word])))
      const corrected = active.filter(({ statement: s, ...entry }) =>
        (s.type === 'allergy' || s.type === 'avoid') &&
        (from.length > 0 ? namesOf(s).some((n) => fromNames.has(n)) : entry.conversationId === conversationId && entry.turn === lastUserTurn.get(conversationId)))
      const first = corrected[0]?.statement
      if (first && (first.type === 'allergy' || first.type === 'avoid')) {
        const { type, owner, person } = first
        for (const name of names(corrected)) if (from.length === 0 || fromNames.has(name)) requests.add(name)
        for (const item of to) read.statements.push({ type, owner, ...(person ? { person } : {}), ...item })
      }
    }

    // "Milk", in answer to what a friend's unnamed allergy is, is the friend's.
    const unnamed = unresolved(active)
    const theirs = read.isAnswer && unnamed.every((s) => s.owner === 'other') ? unnamed.at(-1) : undefined
    for (const statement of read.statements) {
      const entry = { statement: theirs && statement.owner === 'self' ? { ...statement, owner: theirs.owner, ...(theirs.person ? { person: theirs.person } : {}) } : statement, turn, conversationId }
      // Saying it again withdraws a request to drop it.
      if (!read.correction) for (const name of namesOf(statement)) for (const list of [requests, alreadyAsked]) list.delete(name)
      active.push(entry)
    }
    fromLatest = requests
    requests = new Set([...alreadyAsked, ...requests])
    lastUserTurn.set(conversationId, turn)
  })

  const statements = active.map((entry) => entry.statement)
  const allergens = new Set<SupportedAllergen>()
  const unsupported = new Set<string>()
  const uncheckedDiets = new Set<string>()
  let diet: DietaryPreference | null = null
  for (const s of statements) {
    if (s.type === 'unspecified') continue
    for (const allergen of s.allergens ?? []) allergens.add(allergen)
    if (s.type !== 'diet') { if (!s.allergens) unsupported.add(s.word) }
    else if (s.diet) diet = diet ? tightenDiet(diet, s.diet) : s.diet
    else uncheckedDiets.add(s.word)
  }
  return {
    allergens: [...allergens].sort(), unsupported: [...unsupported], unspecified: unresolved(active).length > 0, diet,
    uncheckedDiets: [...uncheckedDiets], statements, dropRequests: [...requests],
    newDropRequests: [...fromLatest],
  }
}

const PRONOUNS = set('he she they him her his them their someone somebody usko unko uski uska उसे उसको उनको उन्हें')

/**
 * Unnamed allergies still waiting for a name. Only the same person's named allergy settles one. "Another
 * allergy" needs a name that was not known when it was said, in a later message.
 */
function unresolved(active: Array<{ statement: Statement; turn: number }>): Array<Statement & { type: 'unspecified' }> {
  const people = new Set(active.flatMap(({ statement: s }) => (s.type !== 'diet' && s.owner === 'other' && !PRONOUNS.has(s.person ?? '') ? [s.person] : [])))
  const samePerson = (a: Statement, b: Statement) =>
    a.owner === b.owner && (a.person === b.person || (people.size <= 1 && (PRONOUNS.has(a.person ?? '') || PRONOUNS.has(b.person ?? ''))))
  return active.flatMap(({ statement: s, turn }) => {
    if (s.type !== 'unspecified') return []
    const theirs = active.filter((other) => other.statement.type === 'allergy' && samePerson(other.statement, s))
    const known = new Set(theirs.filter((other) => other.turn <= turn).flatMap((other) => namesOf(other.statement)))
    const named = theirs.some((other) => (s.also ? other.turn > turn && namesOf(other.statement).some((n) => !known.has(n)) : other.turn >= turn || s.refersBack))
    return named ? [] : [s]
  })
}

/** The saved rules plus what was said in chat. It can only add allergens and pick the stricter diet. */
export function addChatRestrictions(saved: Restrictions, chat: Pick<ChatRestrictions, 'allergens' | 'diet'>): Restrictions {
  return {
    diet: chat.diet ? tightenDiet(saved.diet, chat.diet) : saved.diet,
    allergens: [...new Set([...saved.allergens, ...chat.allergens])].sort(),
  }
}

/**
 * What this customer has said in conversations that are still active: a message of theirs in the last 24
 * hours, or since 24 hours before their open cart was created, however long that cart stays open. Emptying a
 * cart or changing restaurant closes one cart and starts another, so abandoned carts less than 24 hours apart
 * count as one. A placed order ends that chain. Every message of those conversations is read, not only the
 * recent ones the model sees. Takes only the signed-in customer's id, so it can never read anyone else's chat.
 */
export async function activeChatRestrictions(db: Database, userId: string): Promise<ChatRestrictions> {
  const rows = await db
    .select({ conversationId: messages.conversationId, role: messages.role, content: messages.content, toolCalls: messages.toolCalls })
    .from(conversations)
    .innerJoin(messages, eq(messages.conversationId, conversations.id))
    .where(and(
      eq(conversations.userId, userId),
      sql`EXISTS (
        SELECT 1 FROM messages recent
         WHERE recent.conversation_id = ${conversations.id} AND recent.role = 'user'
           AND recent.created_at >= (
             WITH RECURSIVE chain(started) AS (
               SELECT COALESCE((SELECT c.created_at FROM carts c WHERE c.user_id = ${userId}::uuid AND c.status = 'ACTIVE'), clock_timestamp())
               UNION ALL
               SELECT earlier.created_at FROM chain CROSS JOIN LATERAL (
                 SELECT c.created_at FROM carts c
                  WHERE c.user_id = ${userId}::uuid AND c.status = 'ABANDONED'
                    AND c.created_at < chain.started AND c.updated_at > chain.started - interval '24 hours'
                    AND c.created_at >= COALESCE((SELECT max(o.updated_at) FROM carts o WHERE o.user_id = ${userId}::uuid AND o.status = 'CONVERTED'), '-infinity')
                  ORDER BY c.created_at LIMIT 1) earlier
             )
             SELECT min(started) - interval '24 hours' FROM chain))`,
    ))
    .orderBy(asc(messages.createdAt), asc(messages.id))
  return combineRestrictions(rows)
}

type SavedRules = { dietaryPreference: unknown; allergens: unknown }
/** Sent with one request. It covers that request only and is never stored. */
export type RequestedRules = { diet?: unknown; allergens?: unknown }

/** Saved, chat and request rules together. Each can only tighten the others. */
export function combineRules(saved: SavedRules, chat: Pick<ChatRestrictions, 'allergens' | 'diet'>, requested?: RequestedRules): Restrictions {
  return addChatRestrictions(resolveRestrictions(saved, requested), chat)
}

/** The rules in force for this customer right now. Inside a transaction, pass the transaction. */
export async function rulesFor(
  db: Database, userId: string, saved: SavedRules, requested?: RequestedRules,
): Promise<{ restrictions: Restrictions; chat: ChatRestrictions }> {
  const chat = await activeChatRestrictions(db, userId)
  return { restrictions: combineRules(saved, chat, requested), chat }
}

/** For rules beyond the saved ones, whose own checks and messages stay where they were. */
export function assertDishFits(dish: DishInfo, restrictions: Restrictions, details?: Record<string, unknown>): void {
  const why = 'does not fit what you told Genie or asked for in this request.'
  if (!isDishAllowedByDiet(dish, restrictions.diet)) throw unprocessable('DIETARY_VIOLATION', `A dish ${why}`, details)
  if (!isDishSafeByAllergens(dish, restrictions.allergens)) throw unprocessable('ALLERGEN_VIOLATION', `A dish ${why}`, details)
}

/** Until an allergy is named, no dish can be called safe, so nothing may be added or ordered. */
export function assertAllergyNamed(chat: ChatRestrictions): void {
  if (chat.unspecified) {
    throw unprocessable('ALLERGY_UNSPECIFIED', 'You told Genie about an allergy but not what it is to. Tell Genie what it is, then try again.')
  }
}

/** An order must not go ahead while something it cannot be checked for is known. */
export function assertOrderable(chat: ChatRestrictions): void {
  assertAllergyNamed(chat)
  if (chat.unsupported.length > 0) {
    throw unprocessable(
      'UNVERIFIED_ALLERGEN',
      `This order hasn't been placed. You told Genie to avoid ${chat.unsupported.join(', ')}, and the restaurant data doesn't cover that, so the dishes can't be checked. To continue, go back to Genie: it can only be ordered there, after you answer a separate question about this.`,
      { unsupported: chat.unsupported },
    )
  }
}

export type RestrictionNotice = { uncheckedAllergens: string[]; allergyUnspecified: boolean; uncheckedDiets: string[]; message: string }

/**
 * What the customer asked for that dishes cannot be checked for, to spread into a result. Empty when there
 * is nothing to say. It is for the customer alone, so it must never reach a group friend.
 */
export function restrictionNotice(chat: ChatRestrictions): { restrictionNotice?: RestrictionNotice } {
  const { unsupported, unspecified, uncheckedDiets } = chat
  if (unsupported.length === 0 && !unspecified && uncheckedDiets.length === 0) return {}
  const message = [
    unspecified ? 'An allergy was mentioned without saying what to. Nothing can be added or ordered until Genie is told.' : '',
    unsupported.length > 0 ? `Dishes can't be checked for ${unsupported.join(', ')}: the restaurant data doesn't cover it. It can only be ordered in Genie, after the customer answers a separate question about it.` : '',
    uncheckedDiets.length > 0 ? `Dishes can't be checked for ${uncheckedDiets.join(', ')}: the restaurant data doesn't cover it. Ask the restaurant.` : '',
  ].filter(Boolean).join(' ')
  return { restrictionNotice: { uncheckedAllergens: unsupported, allergyUnspecified: unspecified, uncheckedDiets, message } }
}
