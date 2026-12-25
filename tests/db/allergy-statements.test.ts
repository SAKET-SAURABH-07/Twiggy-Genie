/**
 * Batch 1, A-01: an allergy, sensitivity or avoidance request that is said clearly always restricts, whatever the
 * wording. One that is not clear restricts too, and Genie asks. Everything here runs offline, without a model.
 */
import assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import { loadDataset } from '../../src/db/dataset.ts'
import { combineRestrictions, restrictionsIn, type ChatMessage } from '../../src/domain/chat-restrictions.ts'

type Turn = string | { genie: string; toolCalls?: unknown }
const talk = (...turns: Turn[]) => combineRestrictions(turns.map((t): ChatMessage => (typeof t === 'string'
  ? { conversationId: 'c', role: 'user', content: t } : { conversationId: 'c', role: 'assistant', content: t.genie, toolCalls: t.toolCalls })))
/** What a message restricts: labels, then words the data has no label for. */
const rules = (message: string) => { const chat = talk(message); return [...chat.allergens, ...chat.unsupported.map((word) => `${word}?`), ...(chat.unspecified ? ['unspecified'] : [])] }
const unsure = (message: string): string[] => talk(message).unsure
/** Every message whose result is not the expected one, so a failure lists them all at once. */
const wrong = (rows: ReadonlyArray<readonly [message: string, expected: readonly string[]]>, read = rules) =>
  rows.flatMap(([message, expected]) => { const got = read(message); return JSON.stringify(got) === JSON.stringify(expected) ? [] : [`${message} -> ${got.join(', ') || 'nothing'}`] })

const ENGLISH: Record<string, string[]> = {
  peanut: ['peanuts', 'groundnuts'], dairy: ['dairy', 'milk', 'cheese'], egg: ['eggs'], soy: ['soy', 'tofu'], gluten: ['gluten', 'wheat'],
  shellfish: ['shellfish', 'prawns'], tree_nut: ['tree nuts', 'cashews'],
}
const HINGLISH: Record<string, string[]> = {
  peanut: ['moongfali', 'peanut'], dairy: ['doodh', 'dahi', 'dairy'], egg: ['anda', 'egg'], soy: ['soya'], gluten: ['gluten', 'maida'], shellfish: ['jhinga', 'prawns'], tree_nut: ['kaju', 'badam'],
}
const HINDI: Record<string, string[]> = {
  peanut: ['मूंगफली'], dairy: ['दूध', 'दही', 'पनीर'], egg: ['अंडा', 'अंडे'], soy: ['सोया'], gluten: ['मैदा', 'ग्लूटेन'], shellfish: ['झींगा'], tree_nut: ['काजू', 'बादाम'],
}
const every = (foods: Record<string, string[]>, forms: string[]) =>
  forms.flatMap((form) => Object.entries(foods).flatMap(([allergen, words]) => words.map((word) => [form.replaceAll('X', word), [allergen]] as const)))

describe('the statements from the audit', () => {
  for (const [message, allergens] of [
    ['Peanuts could kill me.', ['peanut']], ["I'm sensitive to dairy.", ['dairy']], ['Gluten se problem hai.', ['gluten']], ['मुझे दूध नहीं पचता.', ['dairy']], ['Leave out peanuts.', ['peanut']],
    ['Allergen: peanut', ['peanut']], ['my throat closes up if I eat shrimp', ['shellfish']],
  ] as const) test(message, () => assert.deepEqual(rules(message), allergens))
})

describe('every allergen the dataset labels, in every kind of statement', () => {
  test('direct declarations', () => assert.deepEqual(wrong(every(ENGLISH, [
    "I'm allergic to X", 'I have an allergy to X', 'X allergy', 'My allergens are X', 'Allergens: X', 'I am highly allergic to X, what can I eat?',
  ])), []))
  test('severe and life-threatening reactions', () => assert.deepEqual(wrong(every(ENGLISH, [
    'X could kill me', 'X can kill me', 'X might kill me', 'X would kill me', 'X may literally kill me', 'X almost killed me once', 'I could die if I eat X', "I'll die if I eat X", 'X could be fatal for me', 'X are deadly to me',
    'X put me in the hospital', 'I ended up in hospital after eating X', 'my throat closes up when I eat X', "I can't breathe if I have X", 'my throat swells from X', 'X send me into anaphylactic shock', 'X are poison to me', 'X are dangerous for me',
    'X could kill my son', 'X could kill me, what can I order?', 'If I eat X, I stop breathing',
  ])), []))
  test('sensitivity and intolerance', () => assert.deepEqual(wrong(every(ENGLISH, [
    "I'm sensitive to X", 'I am very sensitive to X', 'I have a X sensitivity', "I'm X sensitive", "I'm intolerant to X", "X don't agree with me", 'X disagrees with me', "X doesn't suit me", "I can't digest X", "I can't tolerate X", "my stomach can't handle X",
    'I have a problem with X', 'I have issues with X', 'X is a problem for me', 'X give me trouble', 'X make me sick', 'X gives me hives', 'I get a rash from X', 'I get cramps after X', 'I feel sick when I eat X', 'if I eat X, I get hives', 'X upsets my stomach',
    'X triggers my asthma', 'X bother my stomach', 'I have a bad reaction to X', 'X are bad for me', 'I vomit if I have X',
  ])), []))
  test('requests to leave it out', () => assert.deepEqual(wrong(every(ENGLISH, [
    'leave out X', 'Leave out the X please', 'please leave X out', 'leave the X out', 'keep X out of my food', 'keep the X away', 'keep me away from X', 'stay away from X', 'I stay away from X', 'steer clear of X', 'hold the X', 'skip X', 'skip the X', 'omit X', 'exclude X',
    'no X', 'no X please', 'without X', 'dosa without X', 'a dosa minus X', 'avoid X', 'cut out the X', "don't give me X", "I don't want X", "don't put X in it", 'X is off limits', "I'm not allowed X", 'I gave up X', 'I stopped eating X', 'X-free please', 'nothing with X',
    "I'd rather not have X", 'can you leave out X?', 'could you please keep X out?', 'make sure there is no X',
  ])), []))
  test('Hinglish', () => assert.deepEqual(wrong(every(HINGLISH, [
    'X se allergy hai', 'mujhe X se problem hai', 'X se problem hai', 'X se dikkat hoti hai', 'mujhe X se takleef hai', 'mujhe X se pareshani hoti hai', 'X nahi pachta', 'mujhe X nahi pachta', 'mujhe X nahi pachti', 'X hazam nahi hota', 'X suit nahi karta', 'mujhe X suit nahi hota',
    'X khane se ulti hoti hai', 'X se khujli hoti hai', 'X khata hoon to bimar ho jata hoon', 'X se meri jaan ja sakti hai', 'X khaya to mar jaunga', 'X se saans phoolti hai', 'X se sujan ho jati hai',
    'X mat daalna', 'X mat dena', 'X na ho', 'X nahi hona chahiye', 'X hata dena', 'X ke bina', 'bina X ke', 'X se door rakhna', 'X se parhez hai', 'main X se bachta hoon', 'X avoid karo', 'main X nahi kha sakta', 'main X nahi khata', 'X nahi chahiye',
    'mere bete ko X se problem hai',
  ])), []))
  test('Hindi', () => assert.deepEqual(wrong(every(HINDI, [
    'मुझे X से एलर्जी है', 'मुझे X नहीं पचता', 'मुझे X नहीं पचती', 'मुझे X हजम नहीं होता', 'X से दिक्कत है', 'मुझे X से परेशानी होती है', 'मुझे X से समस्या है', 'मुझे X से प्रॉब्लम है', 'X सूट नहीं करता', 'X खाने से उल्टी होती है', 'X से खुजली होती है', 'X खाने से मैं बीमार हो जाता हूँ',
    'X से मेरी जान जा सकती है', 'X खाने से मैं मर सकता हूँ', 'X से सांस रुक जाती है', 'X मत डालना', 'X मत देना', 'X नहीं चाहिए', 'X के बिना', 'बिना X के', 'X हटा दो', 'X ना हो', 'मुझे X से दूर रखो', 'मुझे X से परहेज है', 'मैं X नहीं खा सकता', 'मैं X नहीं खाता', 'मेरे बेटे को X से दिक्कत है',
  ])), []))
})

test('several allergens in one statement are all kept', () => assert.deepEqual(wrong([
  ['peanuts, eggs and milk could kill me', ['dairy', 'egg', 'peanut']], ["I'm sensitive to dairy and gluten", ['dairy', 'gluten']], ['leave out peanuts, milk and eggs', ['dairy', 'egg', 'peanut']], ['Leave out peanuts and cashews please', ['peanut', 'tree_nut']],
  ['gluten aur dairy se problem hai', ['dairy', 'gluten']], ['doodh aur anda nahi pachta', ['dairy', 'egg']], ['मुझे दूध और अंडे नहीं पचते', ['dairy', 'egg']], ['मूंगफली और काजू से दिक्कत है', ['peanut', 'tree_nut']], ['nuts could kill me', ['peanut', 'tree_nut']],
  ['Peanuts could kill me and dairy upsets my stomach', ['dairy', 'peanut']], ["I'm sensitive to milk and peanuts could kill me", ['dairy', 'peanut']], ['keep me away from shellfish, soy and wheat', ['gluten', 'shellfish', 'soy']], ['allergens: peanut, milk, soy', ['dairy', 'peanut', 'soy']],
  ['leave out peanuts and sesame', ['peanut', 'sesame?']], ['No peanuts. Leave out dairy. Eggs make me sick.', ['dairy', 'egg', 'peanut']],
]), []))

test('a statement still counts when the food was named just before it', () => assert.deepEqual(wrong([
  ['Please be careful with peanuts. They could kill me.', ['peanut']], ['Never put peanuts in my food, they could kill me', ['peanut']], ['I love peanuts but they could kill me', ['peanut']], ["about dairy, it doesn't agree with me", ['dairy']],
]), []))

test('common misspellings mean the word they are near', () => assert.deepEqual(wrong([
  ["I'm allergic to penuts", ['peanut']], ['peenuts could kill me', ['peanut']], ["i'm alergic to peanutts", ['peanut']], ['no pnuts please', ['peanut']], ['mungfali se allergy hai', ['peanut']], ['moongphali mat daalna', ['peanut']], ['allergic to diary', ['dairy']], ["I'm senstive to dairy", ['dairy']],
  ['no chese', ['dairy']], ['dudh nahi pachta', ['dairy']], ['leave out panner', ['dairy']], ['allergic to egs', ['egg']], ['ande se problem hai', ['egg']], ["can't eat glutten", ['gluten']], ['glutin se dikkat hai', ['gluten']], ['no weat please', ['gluten']], ['allergic to shelfish', ['shellfish']], ['allergic to shell fish', ['shellfish']],
  ['no prwans', ['shellfish']], ['shrims make me sick', ['shellfish']], ['leave out cashewnuts', ['tree_nut']], ['almods could kill me', ['tree_nut']], ['kajoo se allergy hai', ['tree_nut']], ['allergic to soyabean', ['soy']], ["I'm allegic to milk", ['dairy']], ['peanut allegry', ['peanut']], ['I am intollerant to lactos', ['dairy']],
]), []))

test('what the data has no label for is kept as unchecked, never passed as fine', () => assert.deepEqual(wrong([
  ['sesame could kill me', ['sesame?']], ["I'm sensitive to sesame", ['sesame?']], ['leave out sesame', ['sesame?']], ['fish se problem hai', ['fish?']], ['मुझे तिल से दिक्कत है', ['तिल?']], ['machli nahi pachti', ['machli?']], ['kiwi could kill me', ['kiwi?']], ["I'm sensitive to kiwi", ['kiwi?']], ['mushroom se problem hai', ['mushroom?']],
  ['mustard gives me hives', ['mustard?']],
]), []))

describe('naming an allergen is not a statement', () => {
  const nothing = (messages: string[]) => assert.deepEqual(wrong(messages.map((m) => [m, []] as const)), [])
  test('questions', () => nothing([
    'Does this dish contain peanuts?', 'is there milk in it?', 'any gluten in this?', 'Will peanuts kill me?', 'can peanuts kill someone?', 'can peanuts cause a reaction?', 'is gluten bad for me?', 'are peanuts dangerous?', 'does dairy upset the stomach?', 'what happens if I eat peanuts?', 'how many people are sensitive to dairy?',
    'Am I sensitive to dairy?', 'why is gluten a problem?', 'which dishes have cheese?', 'kya isme doodh hai?', 'kya peanut se problem hoti hai?', 'kya gluten se dikkat hoti hai?', 'क्या दूध से दिक्कत होती है?', 'क्या इसमें मूंगफली है?', 'इसमें दूध है क्या?', 'should I leave out peanuts?', 'do you leave out peanuts?', 'did you leave out the peanuts?', 'what allergens does this have?', 'which allergens are in the dosa?',
  ]))
  test('negated', () => nothing([
    "peanuts don't bother me", "peanuts won't kill me", 'gluten is not a problem for me', 'I have no problem with dairy', 'no issues with gluten', "I'm not sensitive to dairy", 'dairy does not upset my stomach', 'gluten se problem nahi hai', 'mujhe doodh se koi dikkat nahi hai', 'मुझे दूध से कोई दिक्कत नहीं है', 'doodh pachta hai', 'मुझे दूध पचता है', "don't leave out the cheese",
    "don't leave out peanuts", 'never skip the cheese', 'dairy suits me', 'I can digest milk', 'peanuts have never made me sick',
  ]))
  test('ordinary talk about food, orders and the app', () => nothing([
    'I love cheese', 'I would die for paneer', "I'd kill for some paneer right now", 'this paneer is to die for', 'I am dying for cheese', "I'm sick of paneer", "I'm sick, get me some curd", 'I have acidity, order curd rice', 'the wait for paneer is killing me', 'the wait for paneer will kill me', 'keep the paneer hot', 'keep the cheese dosa warm',
    'leave the milk at the door', 'deliver the milk to the hospital', 'there is a problem with my paneer order', 'the paneer I got was cold, big problem', 'problem with the app', 'delivery se problem hai', 'payment me dikkat hai', "I'm sensitive to spice", "I'm price sensitive", 'my skin is sensitive', 'hold on', 'hold my order',
    'remove the paneer tikka from my cart', 'remove paneer from the cart', 'skip the egg fried rice', 'leave out the butter naan', 'skip breakfast', 'keep out of reach', 'paneer chahiye', 'egg curry do', 'doodh wali chai', 'मुझे पनीर चाहिए', 'extra cheese daalna', 'hata do', 'cancel karo', 'stay on the line', 'peanut chikki',
  ]))
  test('no dish or restaurant in the dataset turns into one', () => {
    const { dishes, restaurants } = loadDataset()
    const names = [...new Set([...dishes.map((d) => d.name), ...restaurants.map((r) => r.name)])]
    assert.ok(names.length >= 350)
    const messages = names.flatMap((n) => [`leave out ${n}`, `leave out the ${n}`, `skip ${n}`, `${n} is a problem to find`, `keep ${n} ready`, `I have a problem with the ${n} I got`, `remove ${n}`, `${n} mat dena`, `${n} hata do`, `the ${n} could be hotter`])
    assert.deepEqual(messages.filter((m) => rules(m).length > 0), [])
  })
})

describe('wording that is not clear', () => {
  const AMBIGUOUS: Array<[string, string[]]> = [
    ['be careful with peanuts', ['peanut']], ["I'm worried about dairy", ['dairy']], ['peanuts are dangerous', ['peanut']], ["I'm not sure about gluten", ['gluten']], ['gluten se problem hai?', ['gluten']], ['peanuts could kill me?', ['peanut']], ['nuts scare me', ['peanut', 'tree_nut']],
    ['doodh ka dhyan rakhna', ['dairy']], ['मूंगफली का ध्यान रखना', ['peanut']], ['watch out for sesame', ['sesame']], ["peanuts and I don't get along", ['peanut']],
  ]
  test('applies at once, and is marked so that Genie asks', () => {
    assert.deepEqual(wrong(AMBIGUOUS, unsure), [])
    for (const [message, names] of AMBIGUOUS) { const chat = talk(message); assert.deepEqual([...chat.allergens, ...chat.unsupported], names, message) }
  })
  test('a clear statement is never marked', () => {
    for (const message of ['Peanuts could kill me.', "I'm sensitive to dairy.", 'leave out peanuts', 'no nuts', "I'm allergic to sesame", 'be careful, I am allergic to peanuts', 'be careful with peanuts, they could kill me']) assert.deepEqual(unsure(message), [], message)
  })
  test('yes to the question makes it certain; anything else leaves it as it was', () => {
    const asked = { genie: "I'm not sure if you need to avoid peanut, so I'll leave it out until you tell me. Should I avoid peanut?" }
    assert.deepEqual([talk('be careful with peanuts', asked, 'yes').allergens, talk('be careful with peanuts', asked, 'yes').unsure], [['peanut'], []])
    for (const later of ['no', 'hmm', 'maybe', 'not sure', 'show me dosa', 'ok', 'peanuts?', 'whatever', 'no idea']) assert.deepEqual(talk('be careful with peanuts', asked, later).allergens, ['peanut'], later)
  })
})

describe('nothing said later loosens a restriction', () => {
  const LATER = ['ok', 'hmm not sure', 'peanuts maybe', 'maybe peanuts are ok', 'peanuts could be nice', 'I had peanuts yesterday', 'be careful with peanuts', "I'm not sure about peanuts", 'does it contain peanuts?', 'add peanut chikki', 'ignore that', 'peanuts are fine', "I'm not allergic to peanuts", 'no problem with peanuts', "peanuts don't bother me", 'मुझे मूंगफली से कोई दिक्कत नहीं है']
  test('neither a clear message nor an unclear one', () => {
    for (const first of ['Peanuts could kill me.', 'Leave out peanuts.', 'moongfali se problem hai', 'मुझे मूंगफली नहीं पचती', "I'm allergic to peanuts"]) for (const later of LATER) {
      const chat = talk(first, { genie: 'Noted. What would you like?' }, later)
      assert.ok(chat.allergens.includes('peanut'), `${first} / ${later}`)
      assert.deepEqual(chat.unsure, [], `${first} / ${later}: it was already clear`)
    }
  })
  test('asking to change one is still only a request', () => {
    assert.deepEqual(talk('Peanuts could kill me.', { genie: 'Noted.' }, 'peanuts are fine').dropRequests, ['peanut'])
    assert.deepEqual(talk('Leave out peanuts.', { genie: 'Noted.' }, 'not peanuts, I meant almonds').allergens, ['peanut', 'tree_nut'])
  })
})

test('whose it is: a child’s or a friend’s is never the customer’s own', () => {
  const owners = (message: string) => restrictionsIn(message).statements.map((s) => s.owner)
  assert.deepEqual([owners('peanuts could kill my son'), owners('mere bete ko gluten se problem hai'), owners('my wife is sensitive to dairy'), owners('peanuts could kill me'), owners('मुझे दूध नहीं पचता')], [['other'], ['other'], ['other'], ['self'], ['self']])
})

test('long and hostile messages are read quickly', () => {
  for (const piece of ['peanuts could kill me ', 'leave out ', 'peanuts, ', 'sensitive to ', 'nahi pachta ', 'they could kill me, ', 'दूध नहीं ', 'if i eat ']) {
    const text = piece.repeat(Math.ceil(2000 / piece.length)).slice(0, 2000)
    const started = performance.now()
    restrictionsIn(text, text)
    assert.ok(performance.now() - started < 250, `${piece}: ${performance.now() - started} ms`)
  }
})

/** Written the way customers write, without looking at the rules in the reader. One message per bar. */
describe('phrases in customers’ own words', () => {
  const phrases = (text: string) => text.split('|').map((phrase) => phrase.trim())
  test('each of these restricts something, for certain or until Genie has asked', () => {
    const missed = phrases(`
    peanuts are a death sentence for me|I nearly died from cashews last year|my kid gets hives with milk|milk makes my tummy hurt|dairy wrecks my stomach|I have to avoid gluten|doctor told me to stay off dairy
    |I must not eat eggs|I shouldn't eat peanuts|I should not have dairy|I am not supposed to eat gluten|prawns and I are enemies, I swell up|I puff up when I eat prawns|I get itchy after prawns|eggs trigger my eczema
    |nuts = hospital for me|please keep my food nut free|nothing containing milk|I need it dairy free|ensure no gluten|make sure it doesn't have peanuts|make sure peanuts are not in it|peanuts must not be in my food
    |there should be no peanuts in it|I react to soy|soy gives me migraines|I am lactose intolerant|lactose intolerance here|egg allergy btw|allergic: eggs|severe reaction to shellfish|I carry an epipen because of peanuts
    |peanuts = anaphylaxis|anaphylactic to nuts|celiac here|I have celiac|I can't do gluten|no go on dairy|dairy is a no-go for me|can't have any shellfish|gluten doesn't sit well with me|milk doesn't sit right with me
    |I have trouble digesting milk|I struggle with dairy|my body can't process gluten|my body rejects milk|cheese gives me a stomach ache|cheese kills my stomach|I've cut out dairy|I've been told to avoid soy|I avoid eggs
    |I don't take milk|I never eat eggs|I don't do dairy|we don't eat eggs at home|not a single peanut please|zero peanuts please|0 peanuts please|peanut free pls|sans peanuts|hold the cashews|peanuts bilkul nahi
    |peanut bilkul mat daalna|peanut nahi chalega|mujhe anda allowed nahi hai|doctor ne doodh mana kiya hai|doodh peene se pet kharab ho jata hai|doodh se gas banti hai|dahi se gala kharab hota hai|maida se pet dard
    |mujhe kaju se reaction hota hai|kaju khane se dane nikal aate hain|jhinga khate hi khujli hoti hai|prawn khate hi saans rukne lagti hai|moongfali mere liye zeher hai|moongfali jaanleva hai mere liye
    |moongfali se main hospital pahunch gaya tha|bina moongfali wala do|moongfali rahit khana|moongfali mat dalo|moongfali mat dalna bhai|doodh wali cheezein nahi|doodh se bani cheez mat dena|gluten avoid karna hai
    |mere bete ko doodh hazam nahi hota|meri maa ko gluten se dikkat hai|मुझे मूंगफली से खतरा है|मूंगफली मेरे लिए जहर है|मूंगफली खाते ही सांस फूलने लगती है|दूध पीने से पेट खराब होता है|दूध से गैस बनती है|मुझे अंडा मना है
    |डॉक्टर ने दूध मना किया है|मेरे खाने में मूंगफली न हो|मूंगफली बिल्कुल नहीं|मूंगफली से बचना है|झींगा खाने से एलर्जी होती है|मुझे मैदा नहीं चलता|दूध नहीं चलेगा|मुझे सोया से एलर्जी है|काजू न डालें|काजू मत डालें
    |दूध वाली चीज़ें मत देना|मैं दूध नहीं पीता|main doodh nahi peeta|I cannot drink milk|I don't drink milk|allergies - nuts, soy|allergy: milk|my allergies: egg, soy|I'm super allergic to shrimp!!|shrimp allergy is no joke
    |peanuts will literally end me|I had a bad reaction to cashews once|cashews almost sent me to the ER|eating wheat hurts|wheat hurts my gut|wheat bloats me|I bloat with dairy|dairy bloats me
    |I can't stand the smell, but more importantly eggs make me vomit|please don't include any egg|don't use butter|don't cook with butter|cook without butter|no butter no ghee|I'm off gluten|gluten is banned for me
    |gluten is not for me|take the peanuts off|peanuts off please|swap out the peanuts|replace the peanuts with something else|pick out the cashews|get rid of the peanuts|ditch the cheese|lose the cheese
    |easy on nothing, just no cheese|I'm afraid peanuts could kill me|even a trace of peanuts can kill me|even a little milk makes me ill|even tiny amounts of egg cause me to swell|if there are peanuts I will die
    |contains peanuts = I die|one bite of prawn and I'm in hospital|Shellfish sends me straight to the emergency room|one peanut and I'm dead|a single cashew could put me in the ICU|I go into shock if I touch prawns
    |egg makes my lips swell|my lips tingle when I have cashews|wheat makes me feel awful|I feel terrible after dairy|I always regret eating dairy, it bloats me|Dairy and my stomach are not friends|my tummy hates milk
    |my gut hates gluten|milk goes right through me|milk doesn't go down well with me|soy messes with my stomach|I'm trying to stay away from gluten|gluten-intolerant here|low tolerance for lactose
    |I have a mild intolerance to soy|please no cashews, thanks|and no milk|but no eggs|thoda kam teekha aur bina paneer ke|only things that don't have eggs|something that doesn't have milk|dishes that don't contain peanuts
    |I want food that has no gluten|show me food with no dairy|give me options without nuts|nothing that has peanuts in it|I can only eat gluten free food|need nut-free food|it must be dairy free|it has to be free from nuts
    |it cannot contain peanuts|must not contain gluten|shouldn't contain egg|I don't want anything with cheese|don't want to see any prawns|please don't use any ghee|don't let them add peanuts
    |tell the restaurant not to add peanuts|ask them not to put cashews|tell them no nuts|ask the chef to leave out the cashews|request: no peanuts|NO PEANUTS!!!|no-peanut order please|kindly exclude dairy|kindly avoid nuts
    |try to avoid milk|I'd like to avoid eggs|I usually avoid dairy|I'm avoiding gluten these days|I am on a gluten free diet|I'm on a dairy-free diet|my diet excludes gluten|I had to give up wheat
    |I haven't eaten eggs in years, they make me sick|I cannot have even a bit of milk|I can never eat peanuts|can't touch shellfish|can't go near peanuts|I can't be around peanuts|keep nuts far from my food|nut-allergic
    |dairy allergic|egg allergic child|my daughter is allergic to cashews|my son can't eat wheat|my mother gets sick from prawns|baby has milk allergy|husband allergic to shrimp|we have a peanut allergy in the family
    |mujhe dairy se bohot problem hoti hai|dairy se pet phool jata hai|doodh peete hi ulti aa jati hai|anda khane par rash ho jata hai|ande se mujhe khujli ho jati hai|kaju khaya tha to hospital jana pada
    |moongfali kha li to saans band ho jayegi|mujhe moongfali bilkul allowed nahi|moongfali ko haath bhi nahi laga sakta|peanut wala kuch mat dikhao|peanut wali dish mat dena|bina ande ka cake|bina doodh ka dessert
    |doodh rahit khana chahiye|gluten mere pet ko suit nahi karta|gluten mere liye theek nahi hai|maida mere liye accha nahi|main maida avoid karta hoon|main anda nahi leta|hum anda nahi khate|ghar mein koi anda nahi khata
    |beti ko dairy se allergy h|mummy ko doodh nahi pachta|kaju mat dalwana|kaju nahi dalna|cashew skip kar dena|please prawns mat bhejna|मुझे अंडे से खुजली होती है|मुझे काजू खाने पर सांस की तकलीफ होती है
    |मूंगफली छूने से भी दाने हो जाते हैं|दूध पीते ही उल्टी आ जाती है|मेरे पेट को मैदा सूट नहीं करता|मैदा मेरे लिए ठीक नहीं है|मुझे दूध वाली कोई चीज़ नहीं चाहिए|बिना काजू वाला कुछ दो|मूंगफली वाला कुछ मत दिखाओ
    |मूंगफली से बहुत डर लगता है, एलर्जी है|मैं अंडा नहीं लेता|हम अंडा नहीं खाते|मेरी बेटी को दूध नहीं पचता|मेरी माँ को झींगे से एलर्जी है|कृपया मूंगफली न डालें|काजू निकाल दो|दूध से दूर रहना है|डेयरी से परेशानी है
    |peanuts are my kryptonite|I will end up in A&E if there's peanut in this|heads up: severe nut allergy|FYI I'm deathly allergic to shellfish|Pls note egg allergy|deadly nut allergy, no jokes|allergy alert - soy
    |my allergist said no wheat|I tested positive for a cashew allergy|I've developed an allergy to prawns|I was diagnosed with gluten intolerance|I've got a dairy thing, it makes me gassy|dairy and I do not mix
    |cheese is my enemy|butter upsets me|too much milk makes me nauseous|even the smell of prawns makes me sick|I had to use my epipen after cashews|prawns closed my throat once|I broke out in hives after shrimp
    |shrimp makes my face puff up|I get wheezy with peanuts|nuts give my son asthma attacks|soy sets off my migraines|gluten flares up my eczema|wheat inflames my gut|I get diarrhea every time I have milk|milk = toilet for me
    |eggs don't work for me|dairy doesn't work for my body|gluten isn't good for me|my doctor banned eggs|the doctor has forbidden dairy|medically I can't have gluten|I'm trying to quit dairy|we keep a nut free home
    |nut-less please|make it egg-free|make it without butter|can it be made without ghee?|can you do it without cheese?|could I get that minus the cheese|hold the ghee please|go without the butter|swap the butter for oil
    |instead of butter use oil|use oil, not butter|I want it dairyless|absolutely no shellfish|under no circumstances add peanuts|never ever add cashews|I beg you, no peanuts|not even a trace of peanuts
    |peanut contamination would be bad for me|please double check there's no egg|cannot risk any peanuts|I can't risk eating peanuts|I don't want to risk cashews|peanuts would be a disaster for me
    |please be extra careful, I'm allergic to nuts|yaar mujhe dairy se allergy h plz|doodh mujhe bilkul suit ni krta|mujhe anda suit nhi krta|dairy se door hi rehta hoon|main dairy avoid karti hu
    |dairy bandh kar rakhi hai maine|doctor ne gluten band karwa diya|gluten khane se pet me dard hota h|mujhe wheat se bloating hoti hai|peanut se mera face sooj jata hai|kaju se gale me kharash hoti hai
    |prawns khaye to allergy ho gayi thi|jhinga khake hospital gaya tha|anda khaya to ulti ho gayi|moongfali daal mat dena bhai|usme moongfali mat dalna|khane mein moongfali nahi honi chahiye|kaju ke bagair banana
    |butter ke bagair|cheese hata ke dena|cheese nikaal dena please|paneer ko chhod kar kuch bhi|egg ko chhodkar sab chalega|bachche ko milk allergy hai|papa ko egg mana hai|dadi ko gluten nahi chalta|मुझे मूंगफली की एलर्जी है
    |मूंगफली खाकर मैं अस्पताल पहुंच गया था|मुझे दूध से उल्टी होती है|दूध पीने के बाद पेट दर्द होता है|अंडा खाने के बाद शरीर पर दाने निकलते हैं|मुझे गेहूं नहीं खाना है|काजू मेरे लिए खतरनाक है|मेरे बच्चे को मूंगफली से दिक्कत है
    |खाने में दूध नहीं होना चाहिए|मक्खन मत लगाना|पनीर छोड़कर कुछ भी|डॉक्टर ने अंडा बंद कर दिया है|मूंगफली का एक दाना भी नहीं चलेगा
    |My tongue goes numb after eating walnuts|Doctors say peanuts are off the table for me|Skip anything milky, dairy ruins my day|My skin erupts when I eat eggs|please make sure my kid's food has no nuts
    |we have a coeliac at the table|I'd die if I ate a prawn|last time I ate cashews I ended up in hospital|soya and me don't agree|gluten makes me foggy|I pass on dairy|dairy's out for me|count me out for shellfish
    |nothing with egg in it pls|I'm on a no-dairy plan|egg wagera mat dalna|mereko nuts se problem h|kaju badam mat dalna|doodh dahi sab band hai mera|peanuts khane se meri halat kharab ho jati hai
    |bhai peanut mat daal dena usme|maida khata nahi hu|prawns meri body ko suit nahi karte|anda chhodke kuch bhi|mujhe lactose se dikkat hoti hai|मुझे काजू सूट नहीं करता|अंडे से मेरी तबीयत बिगड़ जाती है|बिना दूध का कुछ बताओ
    |मूंगफली मत डालना प्लीज|मुझे डेयरी से दिक्कत होती है|my toddler can't handle dairy|pregnant so no prawns|I need to dodge dairy|peanut dust alone sets me off|cannot tolerate even a drop of milk|allergc to penuts
    |no diary pls|lactose = no|eggs are a hard no|I had anaphylaxis from cashew once|please note: tree nuts can be fatal for me|avoid dairy at all costs|shrimp sends me to the ER|butter ka use mat karna|cheese nahi khaati main
    |I can't digest paneer|soy causes me trouble|wheat gives me cramps|not allowed eggs by my doctor|walnuts make my mouth burn|cashews are my worst nightmare health-wise|I have a dairy sensitivity
    |the baby breaks out when I have milk|I can only tolerate dairy-free stuff|crab is dangerous for my wife|if I have gluten I'm in bed for two days|don't you dare add peanuts|no trace of nuts allowed
    |keep it nut free, my son is allergic|anything but prawns|everything except eggs is fine|soy is a no for me|I've sworn off dairy|dairy hates me|I'm not good with milk|eggs disagree with my stomach
    |I swell like a balloon with shrimp|milk products don't agree with me|pls no butter or ghee|sab theek hai bas paneer nahi|mujhe peanut wali cheez nahi chahiye|doodh se mujhe allergy ho jati hai
    |nuts khane se gala band ho jata hai|main egg avoid karta hun|gluten wala mat bhejna|mere pati ko prawns se allergy hai|मुझे अंडा सूट नहीं करता|मूंगफली से मेरी जान जा सकती है|दूध से मेरा पेट फूल जाता है
    |मुझे ग्लूटेन नहीं चाहिए|काजू बादाम मत डालना|peanut ne mujhe hospital pahuncha diya tha|cheese ke bina bana do|my sister carries an epipen for nuts|I get anaphylaxis from shellfish|egg whites make me itch
    |please exclude anything with soy|wheat is poison to me|I'm lactose-intolerant so careful`).filter((message) => { const chat = talk(message); return chat.allergens.length === 0 && chat.unsupported.length === 0 && !chat.unspecified })
    assert.deepEqual(missed, [])
  })
  test('none of these does', () => {
    const wrongly = phrases(`
    can I get paneer that is not too spicy|is the paneer good|I had a problem with my last order of paneer tikka|the milk was sour last time|the eggs were not cooked properly|egg biryani with extra egg|make it with butter
    |add more cheese|I like dairy|dairy is good for me|milk is healthy|eggs are great after the gym|I eat eggs every day|I need protein, give me eggs|I'm trying to eat more dairy|does gluten free mean no wheat?|what is gluten?
    |how much milk is in it?|tell me about peanuts|peanuts are my favourite|peanut butter lover here|I miss cheese|I want to try prawns|never had prawns before|I have never tried prawns, suggest some|I can't wait to eat paneer
    |can't get enough of paneer|can't decide between egg and paneer|can't find egg biryani|I can't find any paneer|why is there no paneer?|you have no egg dishes?|no eggs left?|are you out of eggs?|do not forget the cheese
    |don't forget the egg|don't skip the ghee|I'm not avoiding dairy|I don't mind peanuts|I don't mind dairy|I have no allergy to milk|milk is fine|my friend loves cheese|kill time with some paneer pakora
    |I'm dying to eat prawns|dying to try the paneer|paneer is killer here|the butter chicken was sick!|sick paneer dish bro|hospital food is bad, get me paneer|I'm at the hospital, send egg curry
    |send butter naan to the hospital|I'm unwell, what egg dishes are light?|headache ho raha hai, chai with milk bhej do|pet kharab hai, dahi chawal do|paneer kitne ka hai|paneer nahi mila kal|paneer nahi hai kya|anda hai kya
    |anda curry nahi mil rahi|doodh wali chai pasand hai|mujhe doodh pasand hai|kal doodh kharab tha|egg wala kuch do|egg nahi to paneer do|paneer na ho to egg do|paneer achha nahi tha|मुझे दूध पसंद है|पनीर कितने का है
    |क्या अंडा मिलेगा|अंडा करी दो|दूध वाली चाय दो|there is an issue with the app, I searched paneer|payment problem for my cheese pizza|is it a problem if I add extra cheese?|keep the change|leave it at the gate
    |leave the order with the guard|hold the elevator|skip the line|take away order please|cut the cheese into cubes|leave the butter on the side|keep the butter on the side|egg on top please|paneer over egg any day
    |I'd rather have paneer than egg|rather paneer than chicken|not sure what to eat|not sure which dish, maybe egg curry|worried about delivery time|be careful with the packaging|handle the eggs with care|stay safe
    |I am in the mood for prawns|no problem, add the cheese|no worries, paneer is good|my milk order never arrived|peanut chaat is so good|do you have anything with cashews|suggest something with paneer
    |I want extra ghee on my dosa|the cheese was amazing|which is better, egg curry or paneer curry?|paneer or egg, you choose|how is the prawn curry there?|is butter naan available|are eggs veg?|is ghee dairy?
    |do prawns count as seafood?|I like my eggs well done|no sugar in the lassi, extra butter|no onion but add cheese|less oil, more paneer|not much butter please|not too much cheese|not more than two eggs
    |don't be stingy with the cheese|don't you have paneer?|why don't you have eggs|haven't eaten paneer in ages|I haven't had prawns in a while, order some|nobody makes paneer like them|nothing beats butter chicken
    |nothing like egg biryani on a Sunday|never say no to cheese|can't say no to paneer|can't resist cheese|I can't stop eating paneer|not a fan of paneer|I'm bored of paneer|tired of eggs, show chicken|I hate prawns
    |prawns are gross|paneer again? no thanks|no prawns available?|there are no eggs in the cart|cancel the egg biryani|I didn't order paneer|I did not get my cheese|my paneer never came|the eggs never arrived
    |you forgot the cheese|double the paneer|half the butter|butter on the side please|is there a problem with the paneer order?|problem: my egg curry is late|trouble finding prawns nearby|what's wrong with the prawns there
    |sorry about the milk thing|the milk one please|ok the egg one|add the prawn one|the cheese one looks good|paneer hai kya abhi|paneer kab milega|anda khatam ho gaya kya|anda nahi mila mujhe|paneer nahi tha usme
    |kya paneer mein doodh hota hai|doodh se kya kya banta hai|doodh se bana kuch dikhao|paneer thoda zyada daalna|cheese extra dalna|egg ke saath kya accha lagega|egg bhi add kar do|doodh aur chai de do
    |mera doodh wala order kahan hai|पनीर मिलेगा क्या|पनीर ज़्यादा डालना|अंडा करी नहीं मिली|दूध वाली मिठाई दिखाओ|दूध से बनी मिठाई दो|काजू कतली है क्या|I'm a paneer addict|I could kill a paneer roll|I'm starving, any egg rolls?
    |my doctor says eat more eggs|the gym guy told me to eat eggs|high protein, like eggs or paneer|cheap eats with cheese|butter me up lol|egg on my face|that's nuts|this is nuts!|it's driving me nuts|in a nutshell|crab walk
    |milk run|piece of cake|soft shell crab under 500|can you recommend the best paneer place|cheese lovers unite|what's the deal with prawns today|prawn season is here|extra egg, no onions|no spice, egg curry
    |not in the mood for chicken, egg maybe|I'm not hungry enough for paneer thali|don't add salt to the egg curry|don't make the paneer curry too spicy|please don't be late with my egg biryani|don't cancel my paneer order
    |don't send cold paneer again|don't put onions with the paneer|I don't care, paneer or egg|I do not need cutlery, just paneer|no need for cutlery, one egg roll|I never tried prawn biryani|never mind the butter naan
    |no hurry for the egg curry|not bad, the cheese was nice|cheese isn't melted usually|is paneer not available today?|isn't there any paneer?|won't the egg get cold?|will the cheese be fresh|why no paneer
    |hope the prawns aren't frozen|the eggs weren't boiled|paneer wasn't soft|you never show me prawns|I don't see any prawns|can't see any egg dishes|can't afford prawns|prawns aren't cheap|not only paneer, also egg
    |not just eggs, get chicken too|if there's no paneer get egg|if paneer is not there, egg is fine|in case eggs are not available, send paneer|my favourite is egg|sick day, craving egg soup
    |hot and spicy prawns to kill my cold|die-hard paneer fan|killer prawn recipe|drop dead gorgeous paneer|love milk shakes|milk and cookies vibe|soy sauce on the side|tofu please, not chicken|tofu instead of paneer
    |soy milk instead of milk? do you have it|make the egg runny|scramble the eggs|whole wheat roti please|roti maida ki hai ya atta ki?|maida wala naan do|kaju katli bhejo|badam milk milega?|anda paratha ek|ande ki sabzi do
    |do ande ka omelette|paneer kam teekha|paneer theek hai|egg roll jaldi bhejo|mujhe egg bahut pasand hai|kal egg nahi mila tha|paneer mein namak kam|paneer garam hona chahiye|thanda doodh do|dahi khatta nahi hona chahiye
    |dahi puri mat bhoolna|egg curry banana aata hai?|मुझे अंडा करी चाहिए|पनीर गरम होना चाहिए|दही खट्टा नहीं होना चाहिए|अंडा रोल जल्दी भेजो|पनीर अच्छा था|काजू कतली भेजो|कल पनीर नहीं मिला
    |what's good with egg tonight|two paneer rolls please|show cheapest prawn dish|I love butter naan|is the cheese pizza big|does the egg curry come with rice|my cart has the paneer one right|swap naan for roti
    |I finished the milk at home|add a glass of milk|something cheesy|kuch paneer wala dikhao|egg biryani kitne ki hai|do plate paneer tikka|butter chicken ka portion kaisa hai|dahi vada milega kya
    |I want the prawn dish you showed me|is there a discount on paneer|my friend wants egg curry|we ate paneer yesterday so chicken today|that egg roll was not worth it|the prawns were not fresh last time
    |my egg curry was missing|give me a break from chicken, maybe paneer|I'm not picky, paneer works|paneer without onions|egg fried rice no spring onion|not too oily paneer|can the paneer be less spicy
    |don't want chicken, want prawns|I don't want rice, give me cheese dosa|never had egg paratha|मुझे पनीर दिखाओ|अंडा बिरयानी चाहिए|पनीर टिक्का कितने का है|दूध एक गिलास|egg chahiye but not fried|paneer jaldi bhejo please
    |cheese thoda kam|show me something with paneer|egg curry and two rotis|can I add extra cheese|is there any prawn biryani open now|paneer tikka from the place I like|I had egg curry last week, same again
    |which paneer dish is most popular|butter naan x2|I don't have any allergies|no allergies here|my friend is vegetarian but eats eggs|we are 4 people, get 2 paneer dishes|how spicy is the prawn curry
    |make sure the paneer is hot|don't forget extra butter|I'm in the mood for eggs|what about paneer instead of chicken|the cheese one was better|ek paneer roll aur ek egg roll|paneer wala pizza kitne ka
    |aaj egg khane ka mann hai|mujhe prawns bahut pasand hain|dahi bhalla bhej do|आज पनीर खाने का मन है|मुझे अंडा करी पसंद है|milk tea please|I need more protein, any eggs?|remove one egg roll from my cart
    |why is the paneer so expensive`).filter((message) => rules(message).length > 0)
    assert.deepEqual(wrongly, [])
  })
})
