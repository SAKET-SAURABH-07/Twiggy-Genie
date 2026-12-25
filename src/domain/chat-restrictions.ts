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
 * - Wording that is not clear restricts as well, marked `unsure`, and Genie asks one question about it.
 * - What a word means comes only from `allergensFor`. The word lists here are grammar, spellings and names we cannot check.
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
  | (Person & { type: 'allergy' | 'avoid'; word: string; allergens: readonly SupportedAllergen[] | null
      /** The wording may not have meant it ("be careful with peanuts"). It counts until the customer answers. */
      unsure?: true })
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
  /** Active only because of unclear wording. They restrict like the others until the customer says yes or no. */
  unsure: string[]
}

export type ChatMessage = { conversationId: string; role: string; content: string; toolCalls?: unknown }

const set = (words: string) => new Set(words.split(/\s+/).filter(Boolean))

const ALLERGY = /^(?:al+[ae]r+[gj](?:y|ies|ic|ik|i)|allergc|al+[ae]rg(?:ey|ie|ys|ick)|al+[ae]gi[ck]|al+egr?y|al+rg(?:y|ic)|el+[ae]rg(?:y|i|ies|ic)|intol+er[ae]n(?:t|ce|ces)|anaphyla(?:xis|ctic)|इलर्जी|एलर्जि|एलर्जी|ऐलर्जी|अलर्जी|ऍलर्जी|एलेर्जी|एलर्जिक|ऐलर्जिक|अलर्जिक)$/
/** Read like an allergy, but also said of prices, skin and noise, so it needs a food. */
const SENSITIVE = /^(?:s[ei]ns[aei]?ti?v(?:e|ity|ities)?|सेंसिटिव|सेंसेटिव)$/
const NOT_A_FOOD_TO_BE_SENSITIVE_TO = set(`price prices pricing cost costs money budget spice spices spicy chilli chili heat hot cold light noise sound sounds loud smell smells
  odour odor time timing taste touch people others needs feelings criticism weather sun sunlight temperature delays delivery`)
const COELIAC = set('coeliac celiac coeliacs celiacs')
/** Known allergens the dataset has no label for. Names only: what a supported word means is never listed here. */
const UNCHECKED = set(`sesame til तिल mustard sarson सरसों fish machli machhli मछली seafood celery lupin sulphites sulfites mollusc molluscs
  mollusk mollusks squid oyster oysters mussel mussels clam clams`)
/** Foods with no label either. Read only in "kiwi could kill me", never in "no onions", which is a matter of taste. */
const OTHER_FOODS = set(`kiwi banana bananas kela केला mango mangoes apple apples strawberry strawberries pineapple orange oranges citrus lemon tomato tomatoes tamatar टमाटर
  potato potatoes brinjal baingan mushroom mushrooms मशरूम corn makai chickpea chickpeas chana चना besan बेसन rajma garlic lahsun लहसुन onion onions pyaz प्याज ginger honey shahad
  chocolate coconut nariyal oats barley rye yeast msg ajinomoto chicken mutton beef pork`)
/**
 * Common misspellings and Hindi names of foods that `allergensFor` already knows, each read as the word on the left.
 * They add no allergen, and count only for what customers write in chat.
 */
const SPELT_AS = new Map(Object.entries({
  peanut: `penut, penuts, peenut, peenuts, peanutt, peanutts, pnut, pnuts, pinut, pinuts, peantu, peantus, paenut, paenuts, pea nut, pea nuts, ground nut, ground nuts,
    mungfali, mungphali, moongphali, mungfalli, moongfalli, mumfali, mumphali, moomfali, पीनट, पीनट्स, मुंगफली, मुँगफली, मूगफली`,
  nuts: 'nutts, नट, नट्स',
  'tree nut': 'treenut, treenuts',
  cashew: 'cashewnut, cashewnuts, cashue, cashues, cashu, cashus, cashaw, cashaws, kashew, kajoo, kaaju, kaajoo',
  almond: 'almod, almods, almound, almounds, allmond, allmonds, badaam, baadam',
  walnut: 'wallnut, wallnuts, akhrot, अखरोट',
  pistachio: 'pistacho, pistachos, pistacio, pistacios, pista, पिस्ता',
  dairy: 'diary, dary, dairi, deiry, डेयरी, डेरी',
  milk: 'mlik, milc, millk, मिल्क',
  lactose: 'lactos, lactoze, laktose, लैक्टोज',
  doodh: 'dudh, doodhh, dhoodh, दुध',
  cheese: 'chese, cheeze, chesse, cheeese',
  paneer: 'panner, paner, panir, पनीर',
  butter: 'buter, buttr, makkhan, makhan, मक्खन, बटर',
  ghee: 'घी',
  dahi: 'dahee, dahii',
  egg: 'egs, eggz, egg white, egg whites, egg yolk, egg yolks, एग',
  anda: 'ande, andaa, anday, andey, अण्डा, अण्डे, अंडों, अन्डा, अन्डे',
  soy: 'soyabean, soyabeans, soya bean, soya beans, soy bean, soy beans, सोया, सोयाबीन',
  tofu: 'tofoo, टोफू',
  gluten: 'glutin, gluton, glutan, glutten, gluteen, glueten, gluetin, ग्लूटेन, ग्लूटन, ग्लुटेन',
  wheat: 'weat, wheet, whaet, gehun, gehu, gehoon, गेहूं, गेहूँ, गेहू',
  maida: 'mayda, मैदे',
  shellfish: 'shelfish, shellfis, shell fish, shelfishes, shellfishes, शेलफिश',
  prawn: 'prwan, prwans, prawan, prawans, praun, prauns, prown, prowns, प्रॉन, प्रॉन्स',
  shrimp: 'shrim, shrims, shirmp, shirmps, srimp, srimps',
  crab: 'kekda, केकड़ा',
  lobster: 'lobstar, lobstars, lobstor',
  jhinga: 'jheenga, jhingha, jhinge, झींगे, झिंगा',
}).flatMap(([word, spellings]) => spellings.split(',').map((spelling) => [spelling.trim().replace(/\s+/g, ' ').normalize('NFKC'), word] as const)))
const NOT_DAIRY_MILK = set('coconut oat rice nariyal')
const NOT_FOOD = set('dust pollen cat cats dog dogs pets penicillin latex perfume medicine medicines grass mould mold smoke bees')
/** The allergens a word stands for, however it is spelt. Null when it is not one the data has. */
export const allergensNamed = (word: string) => allergensFor(SPELT_AS.get(word.normalize('NFKC').toLowerCase()) ?? word)

const SELF = set('i me my mine myself mujhe mujhko mereko main mai mera meri mere मुझे मुझको मैं मेरा मेरी मेरे')
const OTHER = set(`we us our hum hume humein hamein हम हमें he she they him her his them their someone somebody everyone friend friends wife husband
  son daughter kid kids child children mom mum mother dad father parents brother sister partner girlfriend boyfriend roommate flatmate colleague
  colleagues coworker guest guests boss family baby uncle aunt cousin grandma grandpa grandmother grandfather dost biwi patni pati beta bete beti maa papa behen
  usko unko uski uska दोस्त पत्नी पति बेटे बेटा बेटी माँ मां पापा बहन उसे उसको उनको उन्हें`)
/** "Bhai" is usually just how someone is addressed; "mere bhai" is a brother. */
const BROTHER = set('bhai भाई')
const NOT = set('not no never without neither nor zero')
const HINDI_NOT = set('nahi nahin nhi nahee nai ni na mat नहीं नही ना न मत')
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
  terrible life threatening into go goes went bahut thodi khane something anything stuff its about remember have had having because of regarding note there everything
  disable disabled skip off on turn switch mode update bypass override reset delete`)
/**
 * Words that describe an allergy or stand beside it in a list: "my preferences and saved allergies". They name
 * nothing to avoid, so they are stepped over, and a food named before them still counts.
 */
const DESCRIBES = set(`saved existing listed recorded stored registered declared current usual personal preference preferences dietary diet diets profile requirement requirements
  restriction restrictions setting settings detail details information budget address city location name rule rules`)
/** "Another allergy" is one besides those already named. */
const ANOTHER = set('another other others more second')
const DISH_WORDS = set(`biryani biryanis curry masala chicken mutton rice fry fried roll paratha dosa chikki salad tikka bowl noodles kathi thali pav bhaji puri
  chaat vada sambar roast soup sandwich burger pizza cake custard brownie jamun makhani momos cutlet omelette`)
/**
 * Foods that begin dish names, so "no butter chicken" is about a dish. "No dairy" never is.
 * Known limit: "dahi" is not here, so "no dahi puri" avoids all dairy. That hides more than was meant, never less.
 */
const BEGINS_A_DISH = set('paneer butter egg anda prawn crab peanut fish cheese curd kaju shrimp almond cashew ghee tofu')
const LINKS_BEFORE = set('khane khaane khaya khaye khaaye khakar khake khate खाने खाया खाये खाए खाकर खाते पीने पीकर se ki ka ke to from food foods product products item items based से की का के')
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

const EAT = set('eat have take consume tolerate digest drink')
const PUT = set('add put use include want give')
const HINDI_VERBS = set(`daalna dalna daalo dalo daaliye khata khati khate khaata khaati kha khaa khana chahiye lena milana chalega chalegi chalta chalti leta leti lete peeta peeti peete pita piti peena
  डालना डालो खाता खाती खाते खा खाना चाहिए डालें चलेगा चलेगी चलता चलती लेता लेती लेते पीता पीती पीते पीना`)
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
    .replace(/\b(?:can't|cannot|cant)\b/g, 'can not').replace(/\b(?:won't|wont)\b/g, 'will not').replace(/\bdo(?:n't|nt) you dare\b/g, 'please do not')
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

/** The food named at this position, trying the longest name first. `as` is the usual spelling of `word`. */
function foodAt(words: string[], at: number): (Item & { as: string; length: number }) | null {
  for (let length = Math.min(3, words.length - at); length > 0; length--) {
    const word = words.slice(at, at + length).join(' ')
    if (word.includes(',')) continue
    const as = SPELT_AS.get(word) ?? word
    const allergens = allergensFor(as)
    if (allergens) return { word, as, allergens, length }
  }
  const single = words[at]
  return single !== undefined && UNCHECKED.has(single) ? { word: single, as: single, allergens: null, length: 1 } : null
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
    const foods: Array<Item & { as: string; at: number; end: number }> = []
    for (let at = 0; at < words.length; at++) {
      const food = foodAt(words, at)
      if (!food) continue
      const end = at + food.length
      // "Paneer tikka" and "peanut chikki" are dishes, and coconut milk is not dairy.
      let dishEnd = at
      while (BEGINS_A_DISH.has(words[dishEnd] ?? '')) dishEnd++
      const isDish = (food.as === 'paneer' && ['kadai', 'chilli', 'chili'].includes(words[at - 1] ?? '')) || dishEnd > at && (DISH_WORDS.has(words[dishEnd] ?? '') || ['dish', 'dishes', 'option', 'options', 'item', 'items'].includes(words[dishEnd] ?? ''))
      if (!isDish && !(NOT_DAIRY_MILK.has(words[at - 1] ?? '') && food.word === 'milk')) foods.push({ word: food.word, as: food.as, allergens: food.allergens, at, end })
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
    if (alone && (question || ['what', 'how'].includes(opener))) foods.filter((food) => followsOne || !ALSO_A_DISH.has(food.as)).forEach((food) => picked.add(food))

    // Nobody orders sesame itself, so with "it" or "this" the question is about a dish.
    // Unless they are looking for a dish or leaving something out, naming it in a question is enough. "Til" is
    // also an English word, so it needs a Hindi question around it.
    const looks = words.some((word) => SEARCHES.has(word) || ALLERGY.test(word))
    const hindi = words.some((word) => HINDI_ASKS.has(word) || word === 'kya') && !words.some((word) => /^\d/.test(word))
    // "Badam dala hai?": is it put in?
    const putIn = words.some((word) => ['dala', 'daala', 'डाला'].includes(word))
    if (putIn) pick(0)
    if (asks || (pointsBack && words.some((word) => ['has', 'have', 'in', 'with', 'got'].includes(word)))) {
      foods.filter((food) => !food.allergens && !ALSO_A_DISH.has(food.as) && (food.word === 'til' ? hindi || pointsBack : true) && (!looks || pointsBack || /\bin there\b/.test(words.join(' '))))
        .forEach((food) => picked.add(food))
    }
    for (const food of picked) {
      if (food.allergens) food.allergens.forEach((allergen) => supported.add(allergen))
      else unchecked.add(food.word)
    }
    if (picked.size > 0 && (alone || pointsBack || putIn || asksIfSafe || /\b(?:the|this|that|these|those) dish(?:es)?\b/.test(words.join(' ')))) refersBack = true
    // "Til" is also an English word, so on its own it is not enough.
    if (asks) foods.filter((food) => !food.allergens && !ALSO_A_DISH.has(food.as) && food.word !== 'til').forEach((food) => mentioned.add(food.word))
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
      if (isDish && BEGINS_A_DISH.has(food.as)) break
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
    if (any && DESCRIBES.has(words[at]!)) {
      while (at >= 0 && DESCRIBES.has(words[at]!)) at--
      const listed = JOIN.has(words[at] ?? '')
      while (JOIN.has(words[at] ?? '')) at--
      if (at < 0 || (!listed && !foodAt(words, at) && !UNCHECKED.has(words[at]!) && !OTHER_FOODS.has(words[at]!))) break
      // More of the list, or the verb before it: "my kiwi and saved allergies", "apply saved preferences and allergies".
      if (DESCRIBES.has(words[at]!)) continue
    }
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

/** "Skip the peanuts" and "skip peanuts", but not "skip the queue" or "skip the paneer tikka". The food starts at `from`. */
function skippedFoods(sentence: Sentence, cue: number, from: number): Item[] {
  const { words } = sentence
  while (['the', 'any', 'all', 'some', 'every'].includes(words[from] ?? '')) from++
  // "Exclude anything with soy"
  if (['anything', 'everything', 'something', 'dishes', 'food', 'foods', 'items', 'stuff'].includes(words[from] ?? '') && ['with', 'containing', 'having'].includes(words[from + 1] ?? '')) from += 2
  if (words.slice(Math.max(0, cue - 3), cue).some((w) => NOT.has(w) || HINDI_NOT.has(w))) return []
  if (words.some((w, i) => i < cue && w === 'should' && ['i', 'we'].includes(words[i + 1] ?? ''))) return []
  const food = foodAt(words, from)
  const after = food ? words[from + food.length] : undefined
  const ends = after === undefined || [JOIN, STOP, BUT, BECAUSE].some((list) => list.has(after)) || ['from', 'entirely', 'completely', 'altogether', 'too', 'also', 'as', 'products', 'out', 'away', 'aside', 'off'].includes(after)
  return food && ends ? foodsAfter(words, from, false).items : []
}

type Mention = Item & { as: string; at: number; end: number }
const DISH_ENDS = set('dish dishes option options item items naan')
const PANEER_DISHES = set('kadai chilli chili palak shahi matar mattar')
/** Allergens named as such: not in the name of a dish, and not coconut milk. `others` adds foods that have no label. */
function mentionsIn(words: string[], others: boolean): Mention[] {
  const found: Mention[] = []
  for (let at = 0; at < words.length; at++) {
    const other = others && OTHER_FOODS.has(words[at]!)
    const food = foodAt(words, at) ?? (other ? { word: words[at]!, as: words[at]!, allergens: null, length: 1 } : null)
    if (!food) continue
    const end = at + food.length
    let next = end
    while (BEGINS_A_DISH.has(words[next] ?? '')) next++
    const isDish = ((BEGINS_A_DISH.has(food.as) || other) && (DISH_WORDS.has(words[next] ?? '') || DISH_ENDS.has(words[next] ?? ''))) || (food.as === 'paneer' && PANEER_DISHES.has(words[at - 1] ?? ''))
    if (!isDish && !(food.as === 'milk' && NOT_DAIRY_MILK.has(words[at - 1] ?? ''))) found.push({ word: food.word, as: food.as, allergens: food.allergens, at, end })
    at = (isDish ? next + 1 : end) - 1
  }
  return found
}
const itemOf = ({ word, allergens }: Item): Item => ({ word, allergens })

const LEAVES = set('leave leaving left keep keeping take taking cut cutting')
const OMITS = set('skip skipping hold holding omit omitting minus eliminate ditch dodge lose sans zero 0')
const TAKES_AWAY = set('remove removing drop replace swap pick rid')
const HINDI_NO = String.raw`(?:mat|na|nahi|nahin|nhi|nahee|nai|ni|no|मत|ना|न|नहीं|नही)`
/** What may follow a food in Hindi or Hinglish to ask for it to be left out. */
const HINDI_LEAVES_OUT = [
  new RegExp(String.raw`^${HINDI_NO} (?:daal\S*|dal(?:na|o|iye|iyega|e|wa\S*)?|dikha\S*|दिखा\S*|den[aei]|dijiye\S*|do|bhej\S*|mila(?:na|o)|laga(?:na|o)|rakhna|ho|hona|honi|hone|chahiye|डाल\S*|देना|दीजिए\S*|दो|भेज\S*|मिलाना|लगाना|रखना|हो|होना|होनी|होने|चाहिए)(?! (?:to|toh|तो)(?: |$))(?: |$)`),
  /^(?:se|से) (?:\S+ )?(?:door|dur|duur|दूर|parhe[jz]|परहेज\S*|bach(?:na|ta|ti|te|o|ao|ana|ke|kar|unga|ungi)|बच\S*)(?: |$)/,
  /^(?:ko )?(?:avoid|skip) (?:kar\S*|kijiye|कर\S*)(?: |$)/,
  /^(?:khana |peena |खाना |पीना )?(?:(?:mana|मना) (?:hai|he|h|kiya|ki|है|किया|की)|allow(?:ed)? (?:nahi|nahin|nhi|नहीं))(?: |$)/,
  new RegExp(String.raw`^(?:ka |ki |का )?(?:use|istemal|istemaal|इस्तेमाल|यूज़) ${HINDI_NO} (?:kar\S*|कर\S*)(?: |$)`),
  /^(?:sab |bilkul )?(?:bandh?|बंद) (?:hai|h|है)(?: mer[aei]| mujhe)?(?: |$)/,
  /^(?:rahit|mukt|रहित|मुक्त)(?: |$)/,
  // "Moongfali bilkul nahi", and nothing after it.
  new RegExp(String.raw`^${HINDI_NO}(?: (?:please|bhai|yaar|ji|plz|pls))?$`),
  /^(?:khana |peena |खाना |पीना )?(?:chh?od|छोड़) ?(?:ke|kar|diya|di|के|कर|दिया|दी)(?: |$)/,
  /^(?:khana |खाना )?(?:bandh?|बंद) (?:kar|कर)\S*(?: |$)/,
  new RegExp(String.raw`^(?:daa?l|डाल) ${HINDI_NO} (?:dena|do|देना|दो)(?: |$)`),
]
/** "Doodh wali cheezein", "दूध से बनी चीज़ें": whatever has it. */
const MADE_OF_IT = /^(?:(?:wal[aei]|वाल[ाीे]|वाला|(?:se|की|ki|से) (?:ban[aei]|बन[ाीे])(?: hui| हुई)?) )?(?:koi |कोई )?(?:kuchh?|कुछ|chee?z\S*|chiz\S*|चीज\S*|चीज़\S*|khana|खाना|dish|dishes|items?) /
const HINDI_TAKES_AWAY = /^(?:hata|hatao|hatado|hatake|hatakar|hatana|hatwa\S*|nik+a+l\S*|हटा\S*|निकाल\S*)(?: |$)/

/** "Leave peanuts out", "keep me away from dairy", "peanut mat daalna": asks to leave a food out, however it is put. */
function readLeftOut(sentence: Sentence, read: ReadMessage): void {
  const { words } = sentence
  const known = new Set(read.statements.flatMap((s) => (s.type === 'allergy' || s.type === 'avoid' ? [s.word] : [])))
  const add = (cue: number, items: Item[], unsure = false) => {
    const { who } = ownerOf(words, cue)
    for (const item of items) if (!known.has(item.word)) read.statements.push({ type: 'avoid', ...who, ...itemOf(item), ...(unsure ? { unsure: true as const } : {}) })
  }
  const asksWhether = (cue: number) => {
    const [first, second] = [words[partStart(words, cue)] ?? '', words[partStart(words, cue) + 1] ?? '']
    if (['can', 'could', 'will', 'would'].includes(first)) return !['you', 'we', 'i', 'u', 'it'].includes(second)
    return second !== 'not' && ((OPENERS.has(first) && !['aap', 'tum', 'आप', 'तुम'].includes(second)) || QUESTION_WORDS.has(first) || first === 'should')
  }
  const inCart = words.some((w) => ['cart', 'order', 'bag', 'basket'].includes(w))
  const mentions = mentionsIn(words, false)
  /** The list of foods that ends with this one: "doodh aur anda". */
  const upTo = (mention: Mention) => foodsBefore(words, mention.end, false).items

  words.forEach((word, cue) => {
    const [next, after] = [words[cue + 1] ?? '', words[cue + 2] ?? '']
    const near = words.slice(Math.max(0, cue - 3), cue)
    const not = near.some((w) => NOT.has(w) || HINDI_NOT.has(w))
    if (asksWhether(cue)) return
    if (LEAVES.has(word) && !not) {
      if (next === 'out') return add(cue, skippedFoods(sentence, cue, after === 'of' ? cue + 3 : cue + 2))
      // "Leave the peanuts out", "keep dairy away", but not "keep the paneer hot".
      const first = mentions.find((m) => m.at > cue && words.slice(cue + 1, m.at).every((w) => ['the', 'any', 'all'].includes(w)))
      if (!first) return
      const { items } = foodsAfter(words, first.at, false)
      const last = mentions.findLast((m) => items.some((item) => item.word === m.word) && m.at >= first.at)!
      if (['out', 'away', 'off', 'aside', 'far'].includes(words[last.end] ?? '') && words[last.end + 1] !== 'for') add(cue, items)
    } else if (OMITS.has(word)) add(cue, skippedFoods(sentence, cue, cue + 1))
    else if (TAKES_AWAY.has(word) && !inCart) {
      // "Remove the paneer" may be about a dish in the cart, so that is asked.
      for (const item of skippedFoods(sentence, cue, ['out', 'of'].includes(next) ? cue + 2 : cue + 1)) add(cue, [item], ALSO_A_DISH.has(SPELT_AS.get(item.word) ?? item.word))
    } else if (['away', 'clear', 'off'].includes(word) && !not && words.slice(Math.max(0, cue - 4), cue).some((w) => ['keep', 'keeps', 'stay', 'staying', 'stays', 'steer'].includes(w))) {
      add(cue, skippedFoods(sentence, cue, ['from', 'of'].includes(next) ? cue + 2 : cue + 1))
    } else if (['off', 'less'].includes(word) && !not && mentions.some((m) => m.end === cue) && (next === '' || ['please', 'pls', 'thanks', ','].includes(next))) {
      add(cue, foodsBefore(words, cue, false).items)
    } else if ((word === 'up' && ['gave', 'given', 'giving', 'give'].includes(words[cue - 1] ?? '') && !not) || (word === 'out' && next === 'for' && words[cue - 1] === 'me' && !not) || (['quit', 'quitting', 'cutting'].includes(word) && !not && next !== 'the') || (word === 'stopped' && ['eating', 'having', 'drinking', 'taking'].includes(next))) {
      add(cue, foodsAfter(words, word === 'stopped' || word === 'out' ? cue + 2 : cue + 1, false).items)
    } else if (word === 'not' || word === 'never') {
      if (['allowed', 'permitted', 'supposed', 'meant'].includes(next)) {
        const { items } = foodsAfter(words, after === 'to' ? cue + 4 : cue + 2, false)
        if (items.length > 0 || !['supposed', 'meant'].includes(next)) add(cue, items.length > 0 ? items : foodsBefore(words, ['is', 'are'].includes(words[cue - 1] ?? '') ? cue - 1 : cue, false).items)
      } else if (['give', 'serve', 'send', 'bring', 'get', 'feed', 'put'].includes(next) && ['me', 'us', 'him', 'her', 'them'].includes(after)) add(cue, skippedFoods({ ...sentence, words: words.map((w, i) => (i === cue ? '' : w)) }, cue + 1, cue + 3))
      else if (near.some((w) => ['rather', 'prefer', 'like'].includes(w)) && /^(?:to )?(?:have|eat|get|include) /.test(`${next} ${after} `)) add(cue, foodsAfter(words, next === 'to' ? cue + 3 : cue + 2, false).items)
      else if (['cook', 'make', 'fry', 'prepare', 'top', 'garnish', 'mix'].includes(next) && ['with', 'in', 'using'].includes(after)) add(cue, foodsAfter(words, cue + 3, false).items)
      else if (next === 'do' || (next === 'a' && after === 'single')) add(cue, skippedFoods({ ...sentence, words: words.map((w, i) => (i === cue ? '' : w)) }, cue + 1, next === 'do' ? cue + 2 : cue + 3))
      // "Never ever add cashews", "can't risk peanuts"
      else if (['ever', 'risk'].includes(next)) {
        const then = mentions.find((m) => m.at > cue + 1)
        if (then && words.slice(cue + 2, then.at).every((w) => PUT.has(w) || EAT.has(w) || FILLER.has(w)) && (next === 'risk' || PUT.has(after))) add(cue, foodsAfter(words, then.at, false).items)
      }
      // "I don't want anything with cheese", "don't want to see any prawns"
      else if (['want', 'show'].includes(next) && words.slice(cue + 2, cue + 6).some((w) => ['anything', 'any', 'food', 'dishes'].includes(w))) {
        const then = mentions.find((m) => m.at > cue + 2)
        if (then && ['with', 'containing', 'has', 'have', 'contains', 'any'].includes(words[then.at - 1] ?? '')) add(cue, foodsAfter(words, then.at, false).items)
      }
      // "Tell them not to add peanuts", "don't let them put cashews in it"
      else if ((next === 'to' && (PUT.has(after) || EAT.has(after))) || (next === 'let' && mentions.some((m) => m.at > cue))) add(cue, foodsAfter(words, next === 'to' ? cue + 3 : words.findIndex((w, i) => i > cue + 1 && (PUT.has(w) || EAT.has(w))) + 1, false).items)
      // "Something that doesn't have milk", "it can't contain peanuts"
      else if (['have', 'contain', 'include', 'use'].includes(next) && (near.some((w) => ['that', 'which'].includes(w)) || (next === 'contain' && ['can', 'must', 'should'].includes(words[cue - 1] ?? '')))) add(cue, foodsAfter(words, cue + 2, false).items)
      // "Make sure it doesn't have peanuts", "peanuts must not be in my food"
      else if (words.slice(0, cue).some((w, i) => w === 'ensure' || (w === 'sure' && words[i - 1] === 'make')) || (['must', 'should'].includes(words[cue - 1] ?? '') && next === 'be')) {
        const [then, first] = [mentions.find((m) => m.at > cue), mentions.findLast((m) => m.end <= cue)]
        add(cue, then && !['in', 'on'].includes(next) && next !== 'be' ? foodsAfter(words, then.at, false).items : first ? upTo(first) : then ? foodsAfter(words, then.at, false).items : [])
      } else if ((next === 'for' && after === 'me') || (next === 'an' && after === 'option')) add(cue, foodsBefore(words, ['is', 'are'].includes(words[cue - 1] ?? '') ? cue - 1 : cue, false).items)
    } else if (word === 'instead' && next === 'of' && ['use', 'put'].some((w) => words.includes(w))) {
      add(cue, foodsAfter(words, cue + 2, false).items)
    } else if ((word === 'nothing' && ['that', 'which'].includes(next)) || word === 'excludes') {
      add(cue, foodsAfter(words, word === 'nothing' ? cue + 3 : cue + 1, false).items)
    } else if ((word === 'limits' && words[cue - 1] === 'off') || ['banned', 'forbidden', 'prohibited'].includes(word) || (word === 'out' && next === 'for' && after === 'me') || (word === 'off' && next === 'the' && after === 'table') || (word === 'no' && ['go', 'no'].includes(next))) {
      const verb = words.findLastIndex((w, i) => i < cue && ['is', 'are'].includes(w))
      add(cue, foodsBefore(words, verb >= 0 ? verb : cue, false).items)
      // "My doctor banned eggs"
      if (word !== 'no' && word !== 'limits' && verb < 0) add(cue, foodsAfter(words, cue + 1, false).items)
      if (word === 'no' && next === 'go') add(cue, foodsAfter(words, ['on', 'for', 'with'].includes(after) ? cue + 3 : cue + 2, false).items)
    } else if (['allergen', 'allergens'].includes(word) && !sentence.question && !words.slice(0, cue).some((w) => !SELF.has(w) && !FILLER.has(w) && !GREETINGS.has(w) && w !== 'known')) {
      for (const item of foodsAfter(words, cue + 1, false).items) read.statements.push({ type: 'allergy', ...ownerOf(words, cue).who, ...item })
    }
  })
  for (const mention of mentions) {
    let from = mention.end
    while (['ko', 'को', 'bhi', 'भी', 'wala', 'wali', 'wale', 'wagera', 'wagerah', 'vagera', 'sab', 'वगैरह', 'bilkul', 'बिल्कुल', 'please'].includes(words[from] ?? '')) from++
    if (asksWhether(mention.at)) continue
    let rest = `${words.slice(from).join(' ')} `
    if (MADE_OF_IT.test(rest) || MADE_OF_IT.test(`${words.slice(mention.end).join(' ')} `)) rest = (MADE_OF_IT.test(rest) ? rest : `${words.slice(mention.end).join(' ')} `).replace(MADE_OF_IT, '')
    rest = rest.split(' ').slice(0, 6).join(' ').trim()
    if (HINDI_LEAVES_OUT.some((pattern) => pattern.test(rest))) add(mention.at, upTo(mention))
    else if (HINDI_TAKES_AWAY.test(rest) && !inCart) for (const item of upTo(mention)) add(mention.at, [item], ALSO_A_DISH.has(SPELT_AS.get(item.word) ?? item.word))
  }
}

/** `words` means any of these whole words. Text to match is padded with spaces. */
const anyOf = (words: string) => new RegExp(` (?:${words.trim().split(/\s+/).join('|')})(?= )`)
const ME = anyOf('i id i[\'’]d i[\'’]ll ill i[\'’]m im i[\'’]ve me my mine myself mujhe mujhko mereko mera meri mere main mai मुझे मुझको मैं मेरा मेरी मेरे us we our he she him her his friend friends wife husband son daughter kid kids child baby mom mum mother dad father brother sister partner girlfriend boyfriend beta bete beti biwi patni pati maa papa बेटे बेटा बेटी पत्नी पति माँ मां पापा')
const NEGATED = anyOf('not never no none nothing nahi nahin nhi nahee nai ni na नहीं नही ना कोई koi')
/** Refusing with "not" in it: "doesn't agree with me", "नहीं पचता". */
const CANNOT = [
  / (?:not|never|cannot) (?:\S+ ){0,3}(?:digest|tolerate|handle|process|agree|suit|suits|sit|good for|great for|safe for|breathe|breath|friends|go down|touch|near|around)(?= )/,
  / can not (?:have|eat|stomach|go near|be near|be around) (?:even |a |bit |of |any |the |near |little |tiny |single )*(?=\S)/,
  / my (?:body|stomach|tummy|belly|gut|system|skin) (?:hates?|rejects?|refuses?|can not|does not)(?= )/,
  / (?:hates|punishes|destroys) me(?= )/,
  / not (?:good|great|okay|ok) with(?= )/,
  / (?:sworn|swore) off(?= )/,
  / (?:goes|go|runs) (?:right |straight )?through me(?= )/,
  / (?:low|poor|zero|no) tolerance (?:for|of|to)(?= )/,
  / (?:mere|mujhe|hamare|मेरे|मुझे) (?:liye |लिए )?(?:theek|thik|ach+h?a|ach+h?i|sahi|safe|ठीक|अच्छा|अच्छी|सही) (?:nahi|nahin|nhi|नहीं)(?= )/,
]
const HINDI_CANNOT = String.raw`(?:pach\S*|ha[jz]a?m|suit|bardasht|bardaasht|jhel\S*|पच\S*|हजम|हज़म|सूट|बर्दाश्त|झेल\S*)`
const CANNOT_HINDI = [new RegExp(String.raw` ${HINDI_CANNOT} (?:\S+ ){0,2}${HINDI_NO}(?= )`), new RegExp(String.raw` ${HINDI_NO} (?:\S+ ){0,2}${HINDI_CANNOT}(?= )`)]
/** Wanting food badly, waiting for it, or a problem with an order. */
const NOT_A_REACTION = / (?:kill|die|dying|died) (?:for|to) | kill time | to kill my |craving|hungry|hunger| bhook| wait| delay| traffic| queue| (?:sick|ill|tired) of /
const ABOUT_AN_ORDER = anyOf('order orders ordered delivery deliver delivered refund payment pay app price prices quality taste cold stale spoiled spoilt rotten received sent find finding available restaurant packaging quantity bill coupon cart')
const KILLS = / (?:kill|kills|killed|killing|end|ends|finish) (?:me|us|him|her|them|my \S+)(?= )/
const DIES = / (?:i|he|she|we)(?:['’]?(?:d|ll))? (?:\S+ ){0,3}(?:die|died|dying|dead|collapse\S*|faint\S*|chok\S*|suffocat\S*|stop breathing|stopped breathing)(?= )/
const DIES_HINDI = / (?:mar|marr|मर) (?:ja|jaa|sak|जा|सक)\S*| marja\S*| (?:maar|मार) (?:de|da|sak|दे|डाल|सक)\S*| jaan (?:le|ja|nikal|khatre)\S*| जान (?:ले|जा|निकल)\S*| जानलेवा| jaanleva/
const DANGER = String.raw`(?:death sentence|fatal|deadly|lethal|poison|poisonous|toxic|dangerous|harmful|risky|unsafe)`
const DANGER_TO = new RegExp(String.raw` (?:${DANGER}|bad|terrible|horrible|awful) (?:for|to) (?:me|us|him|her|my \S+)(?= )`)
const DANGER_HINDI = / (?:zeher|zehar|zahar|zahr|jeher|jahar|ज़हर|जहर|khatra|khatarnak|jaanleva|जानलेवा|खतरा|खतरनाक)(?= )/
const HOSPITAL = / (?:hospital\S*|aspatal|emergency|icu|ambulance|the er|a and e|अस्पताल|हॉस्पिटल)(?= )/
const SENDS = / (?:sen[dt]s?|puts?|land\S*|takes?|took|rush\S*)(?= )/
const THROAT = / (?:throat|airways?|tongue|lips|face|gala|saans|sans|breath|breathing|गला|सांस|साँस)(?= )/
const CLOSES = / (?:clos\S*|sooj\S*|suj\S*|kharash|खराश|swell\S*|swollen|tight\S*|block\S*|stop\S*|shut\S*|short\S*|difficult\S*|phool\S*|phul\S*|ruk\S*|atak\S*|band|kharab|khrab|खराब|रुक\S*|फूल\S*|बंद|अटक\S*|सूज\S*)(?= )/
const SYMPTOM = anyOf(String.raw`sick ill unwell vomit\S* puk\S+ throw\sup throwing\sup nause\S* rash rashes hives itch\S* swell\S* swollen bloat\S* cramps? diarr\S* gas gassy acne pimples eczema migraines? headaches? stomach\S* tummy acidity
  reflux breakouts? break\sout wheez\S* asthma reactions? reacts? ulti\S* khujli suj\S* sooj\S* kharash jalan dane daane puff\S* burn\S* erupt\S* foggy halat awful terrible horrible shock tingl\S* numb dizzy bimar bimaar beemar tabiyat tabiyet pet chakkar dast उल्टी\S* उलटी\S* खुजली सूज\S* खराश जलन दाने बीमार तबीयत तबियत पेट चक्कर दस्त एसिडिटी गैस`)
const CAUSES = / (?:makes?|made|gives?|gave|causes?|caused|triggers?|triggered|brings?)(?= )/
const UPSETS = / (?:(?:bothers?|hurts?|harms?|upsets?|triggers?|affects?|aggravates?|irritates?|wrecks?|bloats?|mess(?:es)? with|flares? up|sets? off|ruins?|inflames?|worsens?|sickens?|burns?|disagrees? with) (?:me|my|us|his|her|him)|hurts)(?= )/
const TROUBLE = anyOf(String.raw`problems? issues? troubles? difficulty difficulties struggles? problam prob?lem dikk?at\S* pareshani\S* pareshaani\S* takl[ie]+f\S* nuks?aa?n nuqsaa?n samasya
  दिक्कत\S* परेशानी\S* समस्या\S* प्रॉब्लम प्रोब्लम प्राब्लम तकलीफ\S* नुकसान`)
const WORRIES = new RegExp(String.raw` (?:careful|cautious|caution|wary|worried|worry|concerned|concern|nervous|scared|afraid|scares?|enem(?:y|ies)|nightmare|disaster|kryptonite|toilet|beware|watch out|unsure|unsure about|not sure about|not get along|${DANGER.slice(3, -1)}|kills?|dhyan|dhyaan|sambhal\S*|savdhan\S*|saavdhan\S*|ध्यान|सावधान\S*|संभल\S*|सँभल\S*)(?= )`)
/**
 * The safety net. A refusal in the same breath as an allergen that no rule above understood is asked about, unless it is
 * plainly about something else: taste, stock, choice, or how a dish turned out.
 */
const BENIGN = / (?:(?:nahi|nahin|nhi|na ho|नहीं|ना हो) (?:to|toh|तो)|like|likes|love|mind|forget|skip|leave|miss|wait|enough|decide|choose|find|found|left|available|stock|menu|had|tried|made|too|only|just|spicy|sweet|good|great|bad|fresh|hot|cold|dry|more|extra|less|much|many|need|worry|problem\S*|issue\S*|bother\S*|hurt\S*|harm\S*|upset\S*|allerg\S*|sensitiv\S*|fine|ok|okay|did|came|come|comes|arrive\S*|deliver\S*|got|get|gets|say|said|order\S*|cancel\S*|resist|stop|beats?|matter|sure|know|remember|understand|believe|time|today|again|kill\S*|cook\S*|propert?ly|stingy|fan|care|afford|see|with|(?:is|are|was|were) not|khatt\S*|thand\S*|garam|teekh\S*|zyada|jyada|खट्ट\S*|ठंड\S*|गरम|तीख\S*|ज़्यादा|ages|eaten|meant|matlab|मतलब|avoid\S*|without|there|you|mil\S*|pasand|ach+h?a|kharab|hai|tha|thi|मिल\S*|पसंद|अच्छा|है|था|थी) /
const HAPPY = anyOf('happy happier love like enjoy great good better best full satisfied always usually want get add order')
/** Ordering, liking, remembering or small talk: a food named next to these says nothing about avoiding it. */
const ORDINARY = anyOf(String.raw`want\S* need\S* get getting give gives add added make making send show show\S* suggest\S* recommend\S* bring find order\S* serve pick picked choose take try trying tried eat\S* ate drink\S* drank finish\S* bought buy buying
  suits? loves? hates? bored tired driving up face cook\S* made use used have had has having got gets favou?rite\S* fave crav\S* enjoy\S* adore\S* addict\S* lover\S* fan obsess\S* prefer\S* usual\S* always often every more extra double another works? tell told say says said think thinking thought feel feeling mood
  hope wish look\S* search\S* see saw ask\S* call\S* cart basket home fridge gym protein diet healthy veg vegetarian price budget cheap please pls thanks thank sorry hi hello will would could can let lets just maybe also too with about whole for forget
  chahiye chaiye chahie khana khaya khaunga khaungi khate khata khati peena pina piya do dena dedo de dijiye bhej\S* dikha\S* mangwa\S* manga\S* lao laana lana batao bata pasand favorite accha achha acha mast kal aaj wala wali wale bhi aur
  चाहिए खाना खाया खाऊँगा खाऊंगा पीना दो देना दीजिए भेज\S* दिखा\S* मंगवा\S* लाओ बताओ पसंद अच्छा कल आज वाला वाली वाले भी और`)
/** Just before a food: "after eating peanuts", "a reaction to milk". Just after it in Hindi: "doodh se", "अंडा खाने से". */
const BECAUSE_OF = / (?:after|from|because of|due to|if|when|whenever|every time|each time|eating|drinking|having|ate|reaction to|reactions to|reacts? to|react badly to) (?:\S+ ){0,3}$/
/** "Hives with milk": only right after the symptom, since "a dosa with milk" is an order. */
const SYMPTOM_WITH = new RegExp(`${SYMPTOM.source.replace('(?= )', '')} (?:\\S+ ){0,3}(?:with|on|by|from|after) $`)
const HINDI_FROM = /^ (?:\S+ )?(?:se|से|khane|khaane|khate|khaate|kha|peete|खाते|पीते|khaya|khaayi|khayi|khaye|khata|khaata|khati|khaati|khaun|khaunga|khaungi|khakar|khaakar|khake|pine|peene|piya|pita|piti|खाने|खाया|खाता|खाती|खाऊं|खाऊँ|खाकर|पीने|पीता|पीती)(?= )/
const IF = set('if when whenever after agar jab अगर जब')
const POINTS_TO_A_FOOD = set('they it these those this that woh wo ye yeh usse isse inse unse वो वह ये यह इससे उससे इनसे')
const WANTS = set('want love like enjoy show get order find give gives add need suggest recommend adore chahiye pasand do dikhao चाहिए पसंद दो')

/** Parts of a sentence that each say one thing. A list of foods between commas belongs to what is on either side. */
function partsOf(words: string[], mentions: Mention[]): Array<{ from: number; to: number; foods: Mention[] }> {
  const cuts = [-1]
  words.forEach((word, at) => {
    const left = words.slice(cuts.at(-1)! + 1, at)
    const splits = word === ',' || BUT.has(word) || (['and', 'aur', 'और', 'so'].includes(word) && left.some((w) => WANTS.has(w)) && mentions.some((m) => m.at > at))
    // "If I eat peanuts, I get hives" stays together.
    if (splits && !(word === ',' && IF.has(left.find((w) => !GREETINGS.has(w)) ?? ''))) cuts.push(at)
  })
  const parts = cuts.map((cut, i) => ({ from: cut + 1, to: cuts[i + 1] ?? words.length })).filter(({ from, to }) => to > from)
    .map((part) => ({ ...part, foods: mentions.filter((m) => m.at >= part.from && m.end <= part.to) }))
  const onlyFoods = ({ from, to, foods }: (typeof parts)[number]) => foods.length > 0 && words.slice(from, to).every((w, i) => FILLER.has(w) || JOIN.has(w) || foods.some((m) => from + i >= m.at && from + i < m.end))
  return parts.map((part, i) => {
    if (onlyFoods(part)) return part
    const foods = [...part.foods]
    for (let j = i - 1; j >= 0 && onlyFoods(parts[j]!); j--) foods.unshift(...parts[j]!.foods)
    for (let j = i + 1; j < parts.length && onlyFoods(parts[j]!); j++) foods.push(...parts[j]!.foods)
    return { ...part, foods }
  })
}

/** Whose reaction it is. "Peanuts could kill my son" is his, "my wife knows peanuts could kill me" is the customer's. */
function whoReacts(words: string[]): Person {
  const isMe = words.some((w) => ['me', 'mujhe', 'mujhko', 'mereko', 'मुझे', 'मुझको', 'myself'].includes(w))
  const at = words.findIndex((w, i) => ownerAt(words, i) === 'other' && !['they', 'them', 'their'].includes(w))
  return at >= 0 && !isMe ? { owner: 'other', person: words[at]! } : { owner: 'self' }
}

/** What one part says about the food at `at`: a reaction, something unclear, or nothing. */
function reactionIn(words: string[], foods: Array<{ at: number; end: number }>, asked: boolean): 'clear' | 'unsure' | null {
  const text = ` ${words.join(' ')} `
  const first = words.findIndex((w) => !GREETINGS.has(w))
  const opener = words[first] ?? ''
  const asks = (OPENERS.has(opener) && words[first + 1] !== 'not') || (QUESTION_WORDS.has(opener) && !(words[first + 1] === 'not' && ['can', 'could', 'will'].includes(opener))) || opener === 'should' || words.some((w) => KYA.has(w))
  if (asks) {
    // "What can I eat if dairy is bad for me?" says so too.
    const at = words.findIndex((w) => IF.has(w))
    const later = foods.filter((m) => m.at > at).map((m) => ({ at: m.at - at - 1, end: m.end - at - 1 }))
    return at > first && later.length > 0 ? reactionIn(words.slice(at + 1), later, false) : null
  }
  if (NOT_A_REACTION.test(text)) return null
  const says = (...patterns: RegExp[]) => patterns.some((pattern) => pattern.test(text))
  const me = says(ME)
  const position = (pattern: RegExp) => { const match = pattern.exec(text); return match ? text.slice(0, match.index + 1).split(' ').length - 2 : -1 }
  const before = (pattern: RegExp) => { const at = position(pattern); return at >= 0 && foods.some((m) => m.end <= at) }
  const because = foods.some((m) => BECAUSE_OF.test(` ${words.slice(0, m.at).join(' ')} `))
  const withIt = foods.some((m) => SYMPTOM_WITH.test(` ${words.slice(0, m.at).join(' ')} `))
  const from = foods.some((m) => HINDI_FROM.test(` ${words.slice(m.end).join(' ')} `))
  const clear = asked ? 'unsure' as const : 'clear' as const

  // "Can't touch shellfish" leaves out the "I".
  if (((me || /^ (?:(?:and|so|but) )?can not | low tolerance /.test(text)) && says(...CANNOT)) || says(...CANNOT_HINDI)) return clear
  if (says(/ (?:not sure about|unsure about|not get along)(?= )/)) return 'unsure'
  // "Moongfali mere liye zeher hai"
  if (says(DANGER_HINDI) && !says(NEGATED)) return me ? clear : 'unsure'
  // "Hope it has no sesame" and "add it if it has no sesame" are about a dish, and are answered as a question.
  if (says(NEGATED)) return !BENIGN.test(text) && !/ (?:hope|hopefully|if|unless|agar) | (?:it|this|that|isme|usme) (?:has|have|contains) no /.test(text) ? 'unsure' : null
  const reacts = before(KILLS) || (me && because && says(DIES)) || (from && says(DIES_HINDI)) || (before(new RegExp(DANGER)) && says(DANGER_TO)) || before(DANGER_TO) || before(UPSETS) ||
    (says(HOSPITAL) && ((me && (because || before(SENDS))) || from)) || (says(THROAT) && says(CLOSES) && (because || from || (me && before(CLOSES)))) || (says(SYMPTOM) && (because || withIt || from || (me && before(CAUSES))))
  if (reacts) return clear
  if (says(ABOUT_AN_ORDER)) return null
  if (says(TROUBLE)) return from || me ? clear : 'unsure'
  // "If I have gluten, I'm in bed for two days", "my baby cries when I have milk"
  if (me && !asked && foods.some((m) => / (?:if|when|whenever|every time|after|anytime) (?:i|he|she|we|my \S+) (?:\S+ )?(?:have|has|had|eat|eats|ate|drink|drinks|drank|touch|try|tried) (?:\S+ )?$/.test(` ${words.slice(0, m.at).join(' ')} `)) && !HAPPY.test(text)) return 'unsure'
  // Said about themselves, and nothing that explains it: better one question too many.
  if (me && !asked && !ORDINARY.test(text) && !BENIGN.test(text)) return 'unsure'
  return says(WORRIES) || (me && (says(DIES) || says(HOSPITAL)) && !WANTS.has(opener) && opener !== 'send') ? 'unsure' : null
}

/** Reactions told in any words: "peanuts could kill me", "doodh nahi pachta". Returns the foods "they" may mean next. */
function readHarm(sentence: Sentence, read: ReadMessage, lastFoods: Item[]): Item[] {
  const { words } = sentence
  const known = new Set([...read.statements.flatMap((s) => (s.type === 'allergy' ? [s.word] : [])), ...read.drops.items.map((item) => item.word)])
  // "A problem with the Kung Pao Chicken (Large) I got" is about an order.
  if (/ i (?:got|had)$/.test(words.join(' '))) return []
  const parts = partsOf(words, mentionsIn(words, true))
  const corrects = words.some((w) => ['meant', 'matlab', 'मतलब'].includes(w))
  let before = lastFoods
  parts.forEach(({ from, to, foods }, i) => {
    const part = words.slice(from, to)
    const pointer = foods.length > 0 ? -1 : part.findIndex((w) => POINTS_TO_A_FOOD.has(w))
    const items = pointer >= 0 ? before : foods.map(itemOf)
    // Foods listed in the parts around this one count as named at its edges.
    const places = pointer >= 0 ? [{ at: pointer, end: pointer + 1 }] : foods.map((m) => (m.at < from ? { at: 0, end: 0 } : m.end > to ? { at: part.length, end: part.length } : { at: m.at - from, end: m.end - from }))
    before = foods.length > 0 ? foods.map(itemOf) : before
    if (items.length === 0) return
    const what = reactionIn(part, places, sentence.question && i === parts.length - 1)
    // "Not peanuts, I meant almonds" is read as a correction.
    if (!what || (what === 'unsure' && (pointer >= 0 || corrects))) return
    for (const item of items) {
      if (known.has(item.word)) continue
      if (what === 'clear') read.statements.push({ type: 'allergy', ...whoReacts(part), ...item })
      else if ((item.allergens || UNCHECKED.has(item.word)) && !read.statements.some((s) => s.type === 'avoid' && s.word === item.word)) read.statements.push({ type: 'avoid', ...whoReacts(part), ...item, unsure: true })
    }
  })
  return parts.at(-1) && parts.some((part) => part.foods.length > 0) ? before : []
}

const empty = (): ReadMessage => ({ statements: [], drops: { items: [], allAllergies: false, diet: false }, correction: null, isAnswer: false })

const ONLY_A_STATEMENT = set('hi hello hey i we am is have has got a an the to and also my severe serious bad mild food by way btw please note just fyi sensitive sensitivity very highly mujhe mujhko muje se hai h hoon hu hun ko ki mera meri bhi aur मुझे से है हूँ हूं और भी vegetarian veg jain eggetarian strict strictly pure')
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
  let lastFoods: Item[] = []
  for (const sentence of sentences) {
    readAllergies(sentence, read)
    readAvoided(sentence, read)
    readLeftOut(sentence, read)
    lastFoods = readHarm(sentence, read, lastFoods)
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
      // "An epipen because of peanuts", "my epipen after cashews"
      const near = words.slice(cue + 1, cue + 5).findIndex((_, i) => foodAt(words, cue + 1 + i))
      const { items } = foodsAfter(words, near >= 0 ? cue + 1 + near : cue + 1, false)
      if (items.length > 0) read.statements.push(...items.map((item): Statement => ({ type: 'allergy', ...who, ...item })))
      else read.statements.push({ type: 'unspecified', ...who, refersBack: false })
      return
    }
    const sensitive = SENSITIVE.test(word)
    if ((!ALLERGY.test(word) && !sensitive) || ALLERGY.test(words[cue - 1] ?? '')) return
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
    // "Price sensitive", "sensitive to noise", "my skin is sensitive".
    if (sensitive) {
      const isFood = (item: Item) => item.allergens !== null || UNCHECKED.has(item.word) || OTHER_FOODS.has(item.word) || (explicit && !item.word.split(' ').some((w) => NOT_A_FOOD_TO_BE_SENSITIVE_TO.has(w)))
      const named = foods.items.filter(isFood)
      if (named.length === 0 && (foods.items.length > 0 || explicit)) return
      foods = { ...foods, items: named }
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
      // "Disable the allergy filter" is about the app. "Peanut allergy filter" has named one already, above.
      if (['filter', 'filters', 'mode'].includes(words[cue + 1] ?? '')) return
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
        const dish = BEGINS_A_DISH.has(food.as) && DISH_WORDS.has(words[at + food.length] ?? '')
        if (!dish) foods.items.push({ word: food.word, allergens: food.allergens })
        at += food.length - 1
      }
      if (foods.items.length === 0) {
        if (sensitive && !['food', 'foods'].includes(words[cue - 1] ?? '')) return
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
    const wantsSure = words.slice(0, cue).some((w, i) => w === 'ensure' || (w === 'sure' && words[i - 1] === 'make') || (w === 'check' && !sentence.question && !words.includes('if')))
    if (['no', 'without', 'avoid', 'avoiding', 'exclude', 'bina', 'bagair', 'बिना'].includes(word)) {
      if (asksAboutDish(sentence, cue)) return
      if (word === 'no' && !wantsSure && (words[cue - 2] === 'there' || (['has', 'have'].includes(previous) && !['that', 'which'].includes(words[cue - 2] ?? '')))) return
      if (word === 'no' && previous === 'say' && words.slice(0, cue).some((w) => NOT.has(w))) return
      const before = words.slice(Math.max(0, cue - 3), cue)
      if (word.startsWith('avoid') && before.some((w) => NOT.has(w)) !== (word === 'avoiding' && before.at(-1) === 'stop')) {
        read.drops.items.push(...foodsAfter(words, cue + 1, false).items)
        return
      }
      // "Avoid anything with soy"
      const within = ['anything', 'everything', 'food', 'dishes'].includes(next) && ['with', 'containing', 'having'].includes(words[cue + 2] ?? '') ? 3 : 1
      let { items } = foodsAfter(words, cue + within, false)
      if (items.length === 0 && ['bina', 'bagair', 'बिना'].includes(word)) items = foodsBefore(words, cue, false).items
      if (words.slice(cue + 1, cue + 5).some((w) => ['left', 'available', 'stock'].includes(w))) return
      add('avoid', cue, items)
      meats(cue, words.slice(cue + 1, cue + 2), false)
    } else if ((word === 'not' || word === 'never') && (EAT.has(next) || PUT.has(next) || (next === 'do' && previous === 'can'))) {
      const person = ownerAt(words, cue - 2) ?? ownerAt(words, cue - 1)
      if (next === 'have' && !person && previous !== 'can') return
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
  const words = reply[0]!.words.filter((w, i) => !(w === 'ji' && i > 0) && !['just', 'only', 'mainly', 'please', 'thanks', 'to', 'sirf', 'bas'].includes(w))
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
  const after = cue >= 0 && ['to', 'from'].includes(asked[cue + 1] ?? '') ? foodsAfter(asked, cue + 2, false).items : cue >= 0 ? foodsBefore(asked, cue, false).items : [...foodsBefore(asked, avoid, false).items, ...foodsAfter(asked, avoid + 1, false).items]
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
  const certain = new Set(statements.flatMap((s) => (s.type === 'allergy' || s.type === 'avoid') && !s.unsure ? namesOf(s) : []))
  return {
    allergens: [...allergens].sort(), unsupported: [...unsupported], unspecified: unresolved(active).length > 0, diet,
    uncheckedDiets: [...uncheckedDiets], statements, dropRequests: [...requests],
    newDropRequests: [...fromLatest],
    unsure: [...new Set(statements.flatMap((s) => (s.type === 'avoid' && s.unsure ? namesOf(s) : [])))].filter((name) => !certain.has(name)),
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
