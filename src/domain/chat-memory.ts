import { eq } from 'drizzle-orm'
import type { Database } from '../db/client.ts'
import { userProfiles } from '../db/schema/index.ts'
import type { AwaitingYes } from './chat-checkout.ts'
import { isOnlyStatements, type ChatRestrictions, type Statement } from './chat-restrictions.ts'
import { isClearYes, namesTheOrder, replyLanguage } from './genie-guards.ts'
import { isSupportedDiet, normalizeSupportedAllergens, tightenDiet, type DietaryPreference } from './guardrails.ts'
import { updateProfile } from './profile-service.ts'

/**
 * The things a customer can change about what Genie remembers, each by one fixed question and a clear
 * answer in the very next message:
 *
 * - saving their own allergy or stricter diet to the profile, or keeping it to this chat;
 * - ending a restriction they gave in chat. A saved one can only be changed in the profile;
 * - settling wording that was not clear. It restricts from the start: yes keeps it, only a plain no lifts it.
 *
 * It is all code. The model never sees these answers, cannot ask these questions and cannot write the
 * markers. A yes here never places an order, and a yes to an order never lands here.
 */
type ToSave = {
  allergens: string[]
  diet: DietaryPreference | null
  /** Offered under a reply that may ask something else, so a plain yes or no is not about this. */
  explicit?: true
}
export type MemoryMarker = { awaitingSave: ToSave } | { awaitingDrop: string[] } | { awaitingAvoid: string[] } | { dropped: string[] }
export type MemoryReply = {
  reply: string
  asks: boolean
  /** Stored with the reply. `restriction_dropped` is what `combineRestrictions` acts on. */
  call: { name: 'profile_question' | 'profile_saved' | 'restriction_question' | 'restriction_dropped'; summary: string } & Partial<Record<'awaitingSave' | 'settledSave' | 'toldUnsaved' | 'awaitingDrop' | 'awaitingAvoid' | 'dropped', unknown>>
}
type Stored = { role: string; content: string; toolCalls?: unknown }
type Saved = { dietaryPreference: string; allergens: string[] }

/** Stands for an allergy that was mentioned but never named. The same word as in `dropRequests`. */
const UNNAMED = 'unspecified'
const shown = (name: string) => name.replace(/_/g, ' ')
const list = (names: string[], and = 'and') => names.map(shown).join(', ').replace(/, ([^,]*)$/, ` ${and} $1`)

const markersOf = (toolCalls: unknown) => (Array.isArray(toolCalls) ? toolCalls : []) as Array<{ awaitingSave?: ToSave; settledSave?: ToSave; toldUnsaved?: string[]; awaitingDrop?: string[]; awaitingAvoid?: string[]; awaitingYes?: AwaitingYes } | null>

/** The customer's own supported allergies and stricter diet that the profile does not have yet. */
function ownToSave(statements: Statement[], saved: Saved): ToSave {
  const allergens = statements.flatMap((s) => (s.type === 'allergy' && s.owner === 'self' && s.allergens ? [...s.allergens] : []))
  const stated = statements.flatMap((s) => (s.type === 'diet' && s.owner === 'self' && s.diet ? [s.diet] : []))
  const savedDiet = isSupportedDiet(saved.dietaryPreference) ? saved.dietaryPreference : 'nonveg'
  const diet = stated.reduce<DietaryPreference>((strictest, next) => tightenDiet(strictest, next), savedDiet)
  return { allergens: [...new Set(allergens)].filter((a) => !saved.allergens.includes(a)).sort(), diet: diet === savedDiet ? null : diet }
}
const isEmpty = ({ allergens, diet }: ToSave) => allergens.length === 0 && diet === null

/** Without what this conversation has already asked about. */
function notAskedYet({ allergens, diet }: ToSave, conversation: Stored[]): ToSave {
  const asked = conversation.flatMap((m) => markersOf(m.toolCalls).flatMap((call) => call?.awaitingSave ?? call?.settledSave ?? []))
  return { allergens: allergens.filter((a) => !asked.some((q) => q.allergens.includes(a))), diet: asked.some((q) => q.diet === diet) ? null : diet }
}

/** "peanut allergy and veg diet" */
const nameOf = ({ allergens, diet }: ToSave, hinglish: boolean) => [
  allergens.length > 0 ? `${list(allergens, hinglish ? 'aur' : 'and')} ${allergens.length > 1 && !hinglish ? 'allergies' : 'allergy'}` : '',
  diet ? `${diet} diet` : '',
].filter(Boolean).join(hinglish ? ' aur ' : ' and ')

function saveQuestion(toSave: ToSave, hinglish: boolean): string {
  const { allergens } = toSave
  if (hinglish) return `Kya main aapki ${nameOf(toSave, true)} profile mein save kar doon, taaki hamesha dhyan rakhun?`
  return `Do you want me to save your ${nameOf(toSave, false)} to your profile, so I always ${allergens.length > 0 ? `avoid ${allergens.length > 1 ? 'them' : 'it'}` : 'follow it'}?`
}
const saveCall = (awaitingSave: ToSave) => ({ name: 'profile_question' as const, summary: 'Asked whether to save this to the profile', awaitingSave })

/** What to add to "your order is placed": the one moment when no other question is open. */
export function offerToSave(message: string, statements: Statement[], saved: Saved, conversation: Stored[]): { question: string; awaitingSave: ToSave } | null {
  const awaitingSave = { allergens: notAskedYet(ownToSave(statements, saved), conversation).allergens, diet: null }
  return isEmpty(awaitingSave) ? null : { question: saveQuestion(awaitingSave, replyLanguage(message) !== 'English'), awaitingSave }
}

const ASIDE = '(?:please|pls|plz|too|also|thanks|thank you|genie|ji|bhai)'
const ACCOUNT = '(?:my |the |mere |meri )?(?:account|profile)(?: (?:data|info|details))?'
const THING = '(?:it|this|that|them|these|both|ise|isko|yeh|ye|(?:this|that|the|my|these) (?:allergy|allergies|info|information|data))'
const DO_IT = '(?:kar do|kardo|karo|kar lo|kar dijiye|kar dena|do|dijiye)'
/** The whole message must be one of these, so "save it and add a dosa" is an ordinary request. */
const TO_ACCOUNT = new RegExp(`^(?:(?:yes|yeah|yep|ok|okay|sure|haan|han|ha|theek hai|${ASIDE}) )*(?:${[
  `(?:save|add|put|store|keep|remember)(?: ${THING})? (?:to|in|into|on) ${ACCOUNT}`,
  `save(?: ${THING})?`,
  `${ACCOUNT}(?: (?:mein|me|main|mai|par|pe))?(?: ${THING})?(?: (?:save|add|store|daal|dal|rakh))?(?: ${DO_IT})?`,
  `(?:${THING} )?save ${DO_IT}`,
  `(?:(?:save|remember|keep) ${THING} )?(?:always|permanently|forever|for every order|for all orders|hamesha(?: ke liye)?)`,
].join('|')})(?: (?:${ASIDE}|always|permanently|for every order))*$|^(?:(?:हाँ|हां|जी) )*(?:(?:इसे|यह|मेरे|मेरी) )*(?:(?:अकाउंट|प्रोफ़ाइल|प्रोफाइल) में )?(?:सेव|ऐड) (?:करो|कर दो|कर दीजिए|कर दें|कर लो)$`)
const TO_CHAT = new RegExp(`^(?:(?:no|nope|nah|yes|ok|okay|nahi|nahin|haan|theek hai|${ASIDE}) )*(?:${[
  `(?:(?:remember|keep|use|save|avoid)(?: ${THING})? )?(?:(?:only|just|sirf|bas|for|in|to|is|isi|this|the|our) )*(?:chat|conversation)(?: (?:only|ke liye|mein|me|tak|hi))*`,
  `(?:(?:remember|keep) ${THING} )?(?:(?:only|just|sirf|bas|for) )*(?:now|today|abhi|aaj|temporarily|temporary)(?: (?:only|ke liye|tak))*`,
  `(?:dont|do not) (?:save|add|store)(?: ${THING})?(?: (?:to|in) ${ACCOUNT})?`,
  `(?:${THING} )?(?:save|add) (?:mat|nahi|na)(?: (?:karo|karna|kar|kijiye))?`,
].join('|')})(?: ${ASIDE})*$|^(?:(?:नहीं|जी) )*(?:(?:इसे|सिर्फ|सिर्फ़|केवल|बस) )*(?:(?:इस|इसी) चैट (?:के लिए|में|तक)|अभी के लिए|सेव मत (?:करो|कीजिए|करना)|सेव नहीं करना)$`)

/** Where the customer wants it kept, in answer to that question. Null for anything that says more than that. */
export function rememberChoice(message: string): 'account' | 'chat' | null {
  if (/[?？]/.test(message) || message.length > 80) return null
  const text = message.normalize('NFC').toLowerCase().replace(/[’']/g, '').replace(/[.,!।"“”]+/g, ' ').replace(/\s+/g, ' ').trim()
  return TO_CHAT.test(text) ? 'chat' : TO_ACCOUNT.test(text) ? 'account' : null
}
/** The words on the two buttons in the chat. */
const BUTTONS = new Set(['Save to my account', 'Only this chat'])
/** "I'm allergic to peanuts, only for this chat" has chosen already. */
const CHOSE_CHAT = /,?\s*(?:\b(?:but|and|remember (?:it|this|that)|please)\s+)*\b(?:(?:only|just|sirf|bas)\s+(?:for\s+|in\s+)?(?:this|is|isi)\s+chat(?:\s+(?:ke liye|mein|me|tak))?|(?:for|in)\s+this\s+chat\s+only|(?:only|just)\s+for\s+(?:now|today)|sirf\s+(?:abhi|aaj)\s+ke\s+liye|(?:don['’]?t|do not)\s+save\s+(?:it|this|that))\b/i

const ASKS_TO_SAVE = /\bsave\b|\b(?:add|put|store|update|remember)\b.*\b(?:profile|account)\b|\bremember (?:my|this|that|the)\b/i
const ABOUT_FOOD_RULES = /\ball?erg|\bdiet|\bvegetarian\b|\bjain\b|एलर्जी/i
const NOTHING_ELSE = /^\s*(?:no|nope|nah|none|nothing|nahi|nahin|kuch nahi|नहीं|कुछ नहीं)\b|^\s*(?:नहीं|कुछ नहीं)|\bthat['’]?s (?:all|it)\b|\bonly\b|\bbas\b/i
const ASKED_WHICH = /(?:are you allergic to|allergy to|se allergy hai)\?\s*$/
const DIETS = ['veg', 'eggetarian', 'jain', 'nonveg']

export async function settleMemory(input: {
  db: Database
  userId: string
  message: string
  chat: ChatRestrictions
  /** What this message itself says. */
  said: { statements: Statement[]; isAnswer: boolean }
  saved: Saved
  /** The whole conversation, oldest first, without this message. */
  conversation: Stored[]
  /** The fixed warning about allergies that cannot be checked, when one applies. */
  warning: string | null
  /** Dishes in the cart that the rules no longer allow. */
  unfit: () => Promise<string[]>
}): Promise<MemoryReply | null> {
  const { db, userId, message, chat, said, saved, conversation } = input
  // A button is in English whatever the chat is in, so the customer's own words before it decide.
  const language = replyLanguage(BUTTONS.has(message.trim()) ? conversation.findLast((m) => m.role === 'user')?.content ?? message : message)
  const hinglish = language !== 'English'
  const say = (english: string, inHinglish: string, inHindi = inHinglish) => (language === 'English' ? english : language === 'Hindi' ? inHindi : inHinglish)
  const last = conversation.at(-1)?.role === 'assistant' ? conversation.at(-1)! : null
  const markers = markersOf(last?.toolCalls)
  const what = say('What would you like to eat?', 'Aap kya khana chahenge?', 'आप क्या खाना चाहेंगे?')

  const pendingSave = markers.flatMap((call) => call?.awaitingSave ?? []).at(-1)
  const pendingDrop = markers.flatMap((call) => (call?.awaitingDrop ? [call.awaitingDrop] : [])).at(-1)
  const pendingAvoid = markers.flatMap((call) => call?.awaitingAvoid ?? [])
  const no = /^\s*(?:no|nope|nah|nahi|nahin|नहीं)(?:[\s,]+(?:thanks|thank you|please|don['’]?t|ji))*[\s.!।]*$/i.test(message)
  if (pendingAvoid.length > 0) {
    // Never something they also said clearly, or that the profile has.
    const open = pendingAvoid.filter((name) => chat.unsure.includes(name) && !saved.allergens.includes(name))
    const saysFine = chat.newDropRequests.length > 0 && chat.newDropRequests.every((name) => open.includes(name)) && !message.includes('?')
    if (isClearYes(message) && !namesTheOrder(message)) {
      return { reply: say(`OK, I'll avoid ${list(pendingAvoid)} in our chat. ${what}`, `Theek hai, chat mein ${list(pendingAvoid, 'aur')} se bachunga. ${what}`), asks: true, call: { name: 'restriction_question', summary: 'Kept after your yes' } }
    }
    if (open.length > 0 && (no || saysFine)) {
      const dropped = no ? open : chat.newDropRequests
      return { reply: say(`OK, I won't leave out ${list(dropped)}. ${what}`, `Theek hai, ${list(dropped, 'aur')} nahi hataunga. ${what}`), asks: true, call: { name: 'restriction_dropped', summary: 'Not needed, you said', dropped } }
    }
  }
  if (pendingSave || pendingDrop) {
    const plain = pendingSave ? message.replace(/\bsave (?:it|them|that|this|kar do|kardo|karo)\b/i, 'yes') : message
    const choice = pendingSave ? rememberChoice(message) : null
    const yes = choice !== 'chat' && isClearYes(plain) && !namesTheOrder(message)
    if (pendingSave && (choice === 'account' || (yes && !pendingSave.explicit))) {
      // Only what they still say themselves, joined to what is saved now.
      const done = await db.transaction(async (tx) => {
        const [now] = await tx.select().from(userProfiles).where(eq(userProfiles.userId, userId)).for('update')
        const own = ownToSave(chat.statements, now!)
        const allergens = pendingSave.allergens.filter((a) => own.allergens.includes(a))
        const diet = own.diet !== null && own.diet === pendingSave.diet ? own.diet : null
        if (allergens.length > 0 || diet) {
          await updateProfile(tx as unknown as Database, userId, {
            ...(allergens.length > 0 ? { allergens: normalizeSupportedAllergens([...now!.allergens, ...allergens]).sort() } : {}),
            ...(diet ? { dietaryPreference: diet } : {}),
          })
        }
        return { allergens, diet }
      })
      const rules = [done.allergens.length > 0 ? say(`avoid ${list(done.allergens)}`, `${list(done.allergens, 'aur')} se bachna hai`) : '', done.diet ? say(`follow a ${done.diet} diet`, `${done.diet} diet rakhni hai`) : ''].filter(Boolean)
      return {
        reply: isEmpty(done) ? say(`That's already saved in your profile. ${what}`, `Yeh pehle se profile mein saved hai. ${what}`)
          : say(`Saved. Your profile now says to ${rules.join(' and to ')}. You can change it under Account at any time. ${what}`, `Save ho gaya. Ab aapki profile mein likha hai ki ${rules.join(' aur ')}. Aap ise Account mein kabhi bhi badal sakte hain. ${what}`,
            `सेव हो गया। अब आपके अकाउंट में ${[...done.allergens.map((a) => `${shown(a)} एलर्जी`), ...(done.diet ? [`${done.diet} डाइट`] : [])].join(' और ')} लिखी है। आप इसे Account में कभी भी बदल सकते हैं। ${what}`),
        asks: true, call: { name: 'profile_saved', summary: 'Saved to the profile after your yes' },
      }
    }
    if (pendingSave && choice === 'chat') {
      const { allergens, diet } = pendingSave
      const rule = [allergens.length > 0 ? say(`avoid ${list(allergens)}`, `${list(allergens, 'aur')} se bachunga`, `${list(allergens, 'और')} से बचूँगा`) : '', diet ? say(`keep to a ${diet} diet`, `${diet} diet ka dhyan rakhunga`, `${diet} डाइट का ध्यान रखूँगा`) : ''].filter(Boolean).join(say(' and ', ' aur ', ' और '))
      return {
        reply: say(`OK, only for this chat. I'll ${rule} here and when you order. Nothing is saved to your account. ${what}`,
          `Theek hai, sirf is chat ke liye. Yahan aur order karte waqt ${rule}. Account mein kuch save nahi kiya. ${what}`,
          `ठीक है, सिर्फ़ इस चैट के लिए। यहाँ और ऑर्डर करते समय ${rule}। अकाउंट में कुछ सेव नहीं किया। ${what}`),
        asks: true, call: { name: 'profile_question', summary: 'Kept for this chat only' },
      }
    }
    if (pendingSave && no && !pendingSave.explicit) {
      const kept = [pendingSave.allergens.length > 0 ? say(`avoid ${list(pendingSave.allergens)}`, `${list(pendingSave.allergens, 'aur')} se bachunga`) : '', pendingSave.diet ? say(`keep to a ${pendingSave.diet} diet`, `${pendingSave.diet} diet ka dhyan rakhunga`) : ''].filter(Boolean)
      return {
        reply: say(`OK, I won't save it. I'll still ${kept.join(' and ')} in our chat. ${what}`, `Theek hai, save nahi karunga. Chat mein phir bhi ${kept.join(' aur ')}. ${what}`),
        asks: true, call: { name: 'profile_question', summary: 'Not saved' },
      }
    }
    if (pendingDrop && yes) {
      const open = [...chat.dropRequests, ...(chat.unspecified ? [UNNAMED] : [])]
      const dropped = pendingDrop.filter((name) => open.includes(name))
      const named = dropped.filter((name) => name !== UNNAMED)
      return {
        reply: named.length === 0 ? say(`OK, I'll carry on without it. ${what}`, `Theek hai, uske bina aage badhte hain. ${what}`)
          : say(`OK, I've stopped ${dropText(named, 'avoiding', 'following')}. ${what}`, `Theek hai, ab ${list(named, 'aur')} wali rok nahi hai. ${what}`),
        asks: true, call: { name: 'restriction_dropped', summary: 'Ended after your yes', dropped },
      }
    }
    if (pendingDrop && no) {
      return { reply: say(`OK, nothing changes. ${what}`, `Theek hai, kuch nahi badla. ${what}`), asks: true, call: { name: 'restriction_question', summary: 'Kept' } }
    }
  }

  // "Be careful with peanuts": left out from now on, and asked about once.
  const foods = (unsure: boolean) => [...new Set(said.statements.flatMap((s): string[] => ((s.type === 'allergy' || s.type === 'avoid') && (s.unsure ?? false) === unsure ? [...(s.allergens ?? [s.word])] : [])))]
  const awaitingAvoid = foods(true).filter((name) => chat.unsure.includes(name) && !saved.allergens.includes(name))
  if (awaitingAvoid.length > 0) {
    const clear = foods(false)
    const unfit = await input.unfit()
    return {
      reply: [
        clear.length > 0 ? say(`OK, I'll avoid ${list(clear)}.`, `Theek hai, ${list(clear, 'aur')} se bachunga.`) : '',
        clear.length > 0 ? input.warning ?? '' : '',
        unfit.length > 0 ? say(`${list(unfit)} in your cart can't be ordered for now.`, `Cart mein ${list(unfit, 'aur')} abhi order nahi ho sakta.`) : '',
        say(`I'm not sure if you need to avoid ${list(awaitingAvoid)}, so I'll leave ${awaitingAvoid.length > 1 ? 'them' : 'it'} out until you tell me. Should I avoid ${list(awaitingAvoid)}?`,
          `Mujhe pakka nahi pata ki aapko ${list(awaitingAvoid, 'aur')} se bachna hai ya nahi, isliye abhi use hata raha hoon. Kya main ${list(awaitingAvoid, 'aur')} avoid karun?`),
      ].filter(Boolean).join(' '),
      asks: true, call: { name: 'restriction_question', summary: 'Asked whether to avoid this', awaitingAvoid },
    }
  }

  // "No, only milk", when asked what else they are allergic to.
  const nothingElse = chat.unspecified && last !== null && ASKED_WHICH.test(last.content) && NOTHING_ELSE.test(message) && !message.includes('?')
  // "Are peanuts fine for me?" asks; it does not say so.
  const asksOnly = message.includes('?') && !/\b(?:not|no|stop|remove|forget|ignore|drop|nahi)\b|n['’]t\b|नहीं/i.test(message)
  const requests = nothingElse ? [UNNAMED] : asksOnly ? [] : chat.newDropRequests
  if (requests.length > 0) {
    const inProfile = requests.filter((name) => saved.allergens.includes(name) || (isSupportedDiet(name) && isSupportedDiet(saved.dietaryPreference) && tightenDiet(saved.dietaryPreference, name) === saved.dietaryPreference))
    const names = requests.filter((name) => !inProfile.includes(name))
    const stays = inProfile.length === 0 ? '' : say(
      `${list(inProfile).replace(/^./, (c) => c.toUpperCase())} ${inProfile.length > 1 ? 'are' : 'is'} saved in your profile, so I always follow that. You can change it under your account.`,
      `${list(inProfile, 'aur')} aapki profile mein saved hai, isliye main hamesha iska dhyan rakhta hoon. Aap ise apne account mein badal sakte hain.`)
    if (names.length === 0) return { reply: `${stays} ${what}`, asks: true, call: { name: 'restriction_question', summary: 'Saved in the profile, so it stays' } }
    const named = names.filter((name) => name !== UNNAMED)
    const question = named.length === 0
      ? say('You mentioned an allergy without saying what to. Do you want me to carry on without it?', 'Aapne ek allergy batayi thi, par kis cheez se, yeh nahi. Kya main uske bina aage badhun?')
      : say(
        `You told me this earlier, so it still applies. Do you want me to stop ${dropText(named, 'avoiding', 'following')} for everyone, in all our chats?${names.length > named.length ? ' That includes the one you did not name.' : ''}`,
        `Yeh aapne pehle bataya tha, isliye abhi bhi lagu hai. Kya main ${list(named, 'aur')} wali rok sabke liye, saari chats mein, stop kar doon?`)
    return { reply: [stays, question].filter(Boolean).join(' '), asks: true, call: { name: 'restriction_question', summary: 'Asked whether to end a restriction', awaitingDrop: names } }
  }

  const ownNow = ownToSave(said.statements, { dietaryPreference: 'nonveg', allergens: [] })
  const cannotSave = [...new Set(said.statements.flatMap((s) => (s.type === 'allergy' && s.owner === 'self' && !s.allergens ? [s.word] : [])))]
  const savesLater = rememberChoice(message) === 'account' && /\b(?:account|profile)\b|अकाउंट|प्रोफ/i.test(message) && chat.statements.some((s) => s.type === 'allergy')
  if ((savesLater || (ASKS_TO_SAVE.test(message) && ABOUT_FOOD_RULES.test(message))) && !CHOSE_CHAT.test(message) && !/\b(?:not|never|nahi|mat)\b|n['’]t\b/i.test(message)) {
    const own = ownToSave(chat.statements, saved)
    const awaitingSave = isEmpty(ownNow) ? own : { allergens: own.allergens.filter((a) => ownNow.allergens.includes(a)), diet: own.diet === ownNow.diet ? own.diet : null }
    if (!isEmpty(awaitingSave) && (cannotSave.length === 0 || !isEmpty(ownNow))) return { reply: saveQuestion(awaitingSave, hinglish), asks: true, call: saveCall(awaitingSave) }
    const unchecked = cannotSave.length > 0 ? cannotSave : [...new Set(chat.statements.flatMap((s) => (s.type === 'allergy' && s.owner === 'self' && !s.allergens ? [s.word] : [])))]
    const reply = !isEmpty(ownNow) || (saved.allergens.length > 0 && unchecked.length === 0)
      ? say(`That's already saved in your profile. ${what}`, `Yeh pehle se profile mein saved hai. ${what}`)
      : unchecked.length > 0
        ? say(`I can't save ${list(unchecked)}, because the restaurant data doesn't cover it. Please tell me again when you order another time. ${what}`, `${list(unchecked, 'aur')} save nahi kar sakta, kyunki restaurant ke data mein yeh jaankari nahi hai. Agli baar order karte waqt phir se batayein. ${what}`)
        : chat.statements.length > 0
          ? say(`I only save your own allergies and diet, so nothing was saved. What you told me still applies in our chat. ${what}`, `Main sirf aapki apni allergy aur diet save karta hoon, isliye kuch save nahi kiya. Chat mein jo bataya, woh lagu hai. ${what}`)
          : say('Nothing to save yet. What are you allergic to?', 'Abhi save karne ke liye kuch nahi hai. Aapko kis cheez se allergy hai?')
    return { reply, asks: true, call: { name: 'profile_question', summary: 'Nothing to save' } }
  }

  // A message that only states it. Anything more ("..., show me dinner") goes on to what was asked.
  if (said.isAnswer || markers.some((call) => call?.awaitingYes) || !isOnlyStatements(message.replace(CHOSE_CHAT, ' '), said.statements)) return null
  if (said.statements.some((s) => s.owner !== 'self' || s.type === 'avoid' || (s.type === 'diet' && (!s.diet || s.allergens.length > 0)))) return null
  const own = ownToSave(said.statements, saved)
  const awaitingSave = notAskedYet(own, conversation)
  if (isEmpty(awaitingSave)) return null
  const rules = [own.allergens.length > 0 ? say(`avoid ${list(own.allergens)}`, `${list(own.allergens, 'aur')} se bachunga`) : '', own.diet ? say(`keep to a ${own.diet} diet`, `${own.diet} diet ka dhyan rakhunga`) : ''].filter(Boolean)
  const thing = awaitingSave.diet && awaitingSave.allergens.length === 0 ? say('this diet', 'yeh diet') : awaitingSave.diet ? say('both', 'yeh dono') : awaitingSave.allergens.length > 1 ? say('these allergies', 'yeh allergies') : say('this allergy', 'yeh allergy')
  const unfit = await input.unfit()
  const chose = CHOSE_CHAT.test(message)
  const hindiRules = [own.allergens.length > 0 ? `${list(own.allergens, 'और')} से बचूँगा` : '', own.diet ? `${own.diet} डाइट का ध्यान रखूँगा` : ''].filter(Boolean).join(' और ')
  return {
    reply: [
      chose ? say(`Got it, only for this chat. I'll ${rules.join(' and ')} here and when you order.`, `Samajh gaya, sirf is chat ke liye. Yahan aur order karte waqt ${rules.join(' aur ')}.`)
        : say(`Got it. I'll ${rules.join(' and ')} from now on in our chat.`, `Samajh gaya. Ab se chat mein ${rules.join(' aur ')}.`, `समझ गया। अब से चैट में ${hindiRules}।`),
      unfit.length > 0 ? say(`${list(unfit)} in your cart ${unfit.length > 1 ? "don't fit" : "doesn't fit"}, so please remove ${unfit.length > 1 ? 'them' : 'it'} before ordering.`, `Cart mein ${list(unfit, 'aur')} iske hisaab se theek nahi hai, order se pehle hata dein.`) : '',
      input.warning ?? '',
      cannotSave.length > 0 ? say(`I can't save ${list(cannotSave)} to your profile for the same reason.`, `Isi wajah se ${list(cannotSave, 'aur')} profile mein save nahi ho sakta.`) : '',
      chose ? say(`Nothing is saved to your account. ${what}`, `Account mein kuch save nahi kiya. ${what}`)
        : say(`Do you want me to save ${cannotSave.length > 0 ? `your ${nameOf(awaitingSave, false)}` : thing} to your profile${cannotSave.length > 0 ? '' : ' too'}? If not, I'll remember it only for this chat.`,
          `Kya main ${cannotSave.length > 0 ? nameOf(awaitingSave, true) : thing} aapki profile mein save kar doon? Nahi to ise sirf is chat ke liye yaad rakhunga.`,
          `क्या मैं इसे आपके अकाउंट में सेव कर दूँ? नहीं तो इसे सिर्फ़ इस चैट के लिए याद रखूँगा।`),
    ].filter(Boolean).join(' '),
    asks: true, call: chose ? { name: 'profile_question', summary: 'Kept for this chat only', settledSave: awaitingSave } : saveCall(awaitingSave),
  }
}

/**
 * What to say under a reply to a message that named the customer's own allergy and asked for something as well
 * ("I'm allergic to peanuts, show me dinner"). It is not a question, because the reply above may end in one, and a
 * yes to that must never save anything. Null when there is nothing new to say.
 */
export function howToRemember(message: string, statements: Statement[], saved: Saved, conversation: Stored[]): { text: string; call: MemoryReply['call'] } | null {
  const language = replyLanguage(message)
  const say = (english: string, inHinglish: string, inHindi: string) => ({ English: english, Hinglish: inHinglish, Hindi: inHindi })[language]
  const { allergens } = notAskedYet({ allergens: ownToSave(statements, saved).allergens, diet: null }, conversation)
  const told = conversation.flatMap((m) => markersOf(m.toolCalls).flatMap((call) => call?.toldUnsaved ?? []))
  const unsaved = [...new Set(statements.flatMap((s) => (s.type === 'allergy' && s.owner === 'self' && !s.allergens && !told.includes(s.word) ? [s.word] : [])))]
  if (allergens.length === 0 && unsaved.length === 0) return null
  const chose = CHOSE_CHAT.test(message)
  const many = allergens.length > 1
  const text = [
    allergens.length === 0 ? '' : chose
      ? say(`I'll avoid ${list(allergens)} only for this chat. Nothing is saved to your account.`, `${list(allergens, 'aur')} se sirf is chat mein bachunga. Account mein kuch save nahi kiya.`, `${list(allergens, 'और')} से सिर्फ़ इस चैट में बचूँगा। अकाउंट में कुछ सेव नहीं किया।`)
      : say(`About your ${nameOf({ allergens, diet: null }, false)}: I'm avoiding ${many ? 'them' : 'it'} in this chat. Say "save to my account" if I should always do that, or "only this chat" if not.`,
        `Aapki ${nameOf({ allergens, diet: null }, true)}: is chat mein iska dhyan rakh raha hoon. Hamesha ke liye "save to my account" kahein, ya sirf abhi ke liye "only this chat".`,
        `आपकी ${list(allergens, 'और')} एलर्जी: इस चैट में इसका ध्यान रख रहा हूँ। हमेशा के लिए "save to my account" कहें, या सिर्फ़ अभी के लिए "only this chat"।`),
    unsaved.length === 0 ? '' : say(
      `I'll remember ${list(unsaved)} for this chat only. It can't go in your account, because dishes can't be checked for it.`,
      `${list(unsaved, 'aur')} sirf is chat ke liye yaad rakhunga. Account mein nahi ja sakta, kyunki dishes mein ise check nahi kiya ja sakta.`,
      `${list(unsaved, 'और')} सिर्फ़ इस चैट के लिए याद रखूँगा। यह अकाउंट में नहीं जा सकता, क्योंकि डिश में इसे जाँचा नहीं जा सकता।`),
  ].filter(Boolean).join(' ')
  return {
    text,
    call: {
      ...(allergens.length > 0 && !chose ? saveCall({ allergens, diet: null, explicit: true }) : { name: 'profile_question' as const, summary: 'Kept for this chat only' }),
      ...(allergens.length > 0 && chose ? { settledSave: { allergens, diet: null } } : {}),
      ...(unsaved.length > 0 ? { toldUnsaved: unsaved } : {}),
    },
  }
}

/** "avoiding peanut and following the veg diet" */
function dropText(names: string[], avoid: string, follow: string): string {
  const diets = names.filter((name) => DIETS.includes(name))
  const foods = names.filter((name) => !DIETS.includes(name))
  return [foods.length > 0 ? `${avoid} ${list(foods)}` : '', ...diets.map((diet) => `${follow} the ${diet} diet`)].filter(Boolean).join(' and ')
}
