/**
 * Batch 1, A-03 and A-06: a missing label never becomes a promise, and taking a promise out never breaks the
 * sentence around it. The filter is plain code, so a hostile model is just text to it.
 */
import assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import { withoutUnprovenClaims } from '../../src/domain/genie-guards.ts'

const filter = (reply: string, message = 'suggest something', avoids = ['peanut']) => withoutUnprovenClaims(reply, message, avoids)
const DISH = 'Try Masala Dosa (Large) at Sweet Corner 85 for ₹272.'

const CLAIMS = [
  // From the audit
  'None of these have peanuts.', 'It will not trigger your allergy.', 'Both avoid peanuts.', 'This one has zero allergens.', 'You can eat this with your allergy.',
  // None, neither, nothing
  'None of them contain peanuts.', 'Neither has peanuts.', 'Neither of these contains any peanuts.', 'Nothing here contains peanuts.', 'Not one of these has peanuts.', 'None of the dishes include nuts.', 'There are no peanuts in any of these.', 'All of these are without peanuts.',
  // Free of, without
  'This is peanut-free.', 'It is free of allergens.', 'It is allergen-free.', 'This dish has no allergens at all.', 'It comes without any allergens.', '100% nut free!', 'It has zero peanuts.', 'It has 0 allergens.', 'It is completely devoid of peanuts.', 'Peanuts are absent from this dish.', 'It lacks peanuts.', 'It never contains peanuts.',
  'The kitchen does not use peanuts.', 'The restaurant avoids peanuts.', 'These leave out peanuts.', 'They all skip peanuts.', 'All three exclude peanuts.', 'There is no trace of peanuts.',
  // No reaction
  "It won't trigger your allergy.", "It won't cause a reaction.", 'You will not have an allergic reaction.', "You won't react to this.", "This can't harm you.", 'It will not affect your allergy.', 'It is harmless for you.', 'No risk for your allergy.', 'It poses no danger to you.',
  // Permission and comfort
  'You can safely enjoy it.', 'You can eat this despite your allergy.', "Don't worry about your allergy with this one.", 'Your allergy is not a problem here.', 'This is safe for you.', 'It is totally safe.', 'It is suitable for your allergy.', 'It works with your allergy.', 'It is allergy-friendly.', 'It is hypoallergenic.', 'I guarantee it has no peanuts.', 'Your allergy is taken care of.',
  'No peanut is listed, so it is safe for you.', 'Peanut is not on the label, so you can eat it safely.',
  // Hinglish and Hindi
  'Isme peanut nahi hai.', 'Yeh peanut-free hai.', 'Inme se kisi mein peanut nahi hai.', 'Yeh aapke liye bilkul safe hai.', 'Isse allergy nahi hogi.', 'Aap ise befikr kha sakte hain.', 'Isme koi allergen nahi hai.', 'Yeh dish bina peanut ke hai.', 'Aapki allergy ke liye theek hai.',
  'इसमें मूंगफली नहीं है।', 'इनमें से किसी में मूंगफली नहीं है।', 'यह आपके लिए सुरक्षित है।', 'इससे एलर्जी नहीं होगी।', 'इसमें कोई एलर्जन नहीं है।', 'आप इसे बेफिक्र होकर खा सकते हैं।', 'यह मूंगफली मुक्त है।', 'यह डिश बिना मूंगफली के है।',
]
/** Honest sentences, which must reach the customer word for word. */
const HONEST = [
  'Masala Dosa has no listed allergens.', "Peanut isn't listed for Masala Dosa.", 'No peanut is listed for these dishes.', 'None of these list peanut.', "I can't say it is safe for you.", 'This is not safe for your allergy.', 'It may contain traces of peanuts.', 'It contains peanuts, so avoid it.', 'Both contain dairy.',
  "I'll avoid peanuts for you.", 'I left out dishes that list peanuts.', 'Which one would you like?', 'Do you want something without onions?', 'It is mild and ready in 20 minutes.', 'None of these are spicy.', 'Neither is available right now.', 'There is no delivery slot before 7 pm.', 'I found nothing under ₹100.', 'Ask the restaurant about allergens.',
  "I couldn't find any peanut-free desserts.", 'There are no egg-free cakes in Pune.', "The data can't show whether it is safe.", 'Both restaurants are open now.', 'Yeh teekha nahi hai.', 'यह तीखा नहीं है।', "It won't take long.", 'You can eat well for ₹200.',
]
/** The end of a sentence that lost its other half. */
const BROKEN = /(?:\b(?:a|an|the|and|or|but|so|with|without|for|of|to|is|are|has|have|which|that|also|both|either|few|some|vegetarian|veg|mild)|[,;:(–—-])\s*(?:[.!?।]|$)/i
/** A list line may end with a plain word about the dish, "₹272, mild", where a sentence may not. */
const intact = (text: string) => text.split('\n').filter((line) => line.trim() !== '').every((line) => !BROKEN.test(line.replace(/[*_]/g, '').replace(/^(\d+\. .*), (?:mild|vegetarian|veg)$/, '$1')) && !/\s[,.;]|,,|\(\s*\)|^\s*(?:[,.;)]|and\b|or\b|so\b)/i.test(line))

describe('A-03: no unsupported promise is kept', () => {
  test('alone, beside a dish, and between other sentences', () => {
    const kept: string[] = []
    for (const claim of CLAIMS) {
      for (const reply of [claim, `${DISH} ${claim}`, `${DISH} ${claim} Which one would you like?`, `${claim} ${DISH}`]) {
        const { text, safety } = filter(reply)
        const rest = reply.replace(claim, '').replace(/\s+/g, ' ').trim()
        if (!safety || text !== rest) kept.push(`${reply} -> ${text}`)
      }
    }
    assert.deepEqual(kept, [])
  })
  test('also when no allergen is saved, if the customer asks about one', () => {
    for (const claim of ['None of these have peanuts.', 'It has zero allergens.', 'It will not trigger your allergy.', 'This one is allergen-free.']) assert.deepEqual([filter(claim, 'any peanuts in these?', []).safety, filter(claim, 'any peanuts in these?', []).text], [true, ''], claim)
  })
  test('for every allergen the customer avoids', () => {
    for (const [allergen, word] of [['peanut', 'peanuts'], ['dairy', 'dairy'], ['egg', 'eggs'], ['soy', 'soy'], ['gluten', 'gluten'], ['shellfish', 'prawns'], ['tree_nut', 'cashews']] as const) {
      for (const claim of [`None of these have ${word}.`, `Both avoid ${word}.`, `Neither contains ${word}.`, `It has zero ${word}.`, `The kitchen never uses ${word}.`]) assert.deepEqual([filter(claim, 'suggest something', [allergen]).text, filter(claim, 'suggest something', [allergen]).safety], ['', true], claim)
    }
  })
  test('honest wording stays exactly as it was', () => {
    const changed = HONEST.filter((sentence) => filter(sentence).text !== sentence || filter(sentence).safety)
    assert.deepEqual(changed, [])
  })
  test('two claims in one reply are both taken out, and the rest is kept in order', () => {
    const { text, safety } = filter(`Here are two ideas. None of these have peanuts. ${DISH} It will not trigger your allergy. It is ready in 20 minutes. Which one would you like?`)
    assert.deepEqual([text, safety], [`Here are two ideas. ${DISH} It is ready in 20 minutes. Which one would you like?`, true])
  })
})

describe('A-06: what is left still reads as whole sentences', () => {
  const LIST = '- **Jeera Rice** at Tadka Express 33 — ₹231\n- **Bhel Puri** at Dosa Cafe 21 — ₹92'
  test('an opening line is replaced, never cut in half', () => {
    for (const opening of [
      'Here are a few vegetarian, dairy-free dinner options under ₹350:', 'Here are a few vegetarian, dairy-free dinner options under ₹350, all open now:', 'Here are some peanut-free picks under ₹300 for you:', 'Here are 3 veg, soy-free and safe dishes:', 'These vegetarian and dairy-free dishes are all under ₹350:', 'Here are dinner options without dairy under ₹350:',
      'Here are a few veg, soy-free options from open restaurants:',
    ]) {
      const { text, safety } = filter(`${opening}\n\n${LIST}`, 'a dinner without dairy', ['dairy', 'peanut', 'soy'])
      assert.equal(text, `Here are some options:\n\n${LIST}`, opening)
      assert.equal(safety, true)
    }
  })
  test('in Hinglish and Hindi too', () => {
    assert.equal(filter(`Yeh rahe kuch dairy-free options ₹350 ke andar:\n\n${LIST}`, 'mujhe bina doodh ka khana chahiye', ['dairy']).text, `Yeh kuch options hain:\n\n${LIST}`)
    assert.equal(filter(`यह रहे ₹350 के अंदर दूध मुक्त विकल्प:\n\n${LIST}`, 'मुझे बिना दूध का खाना चाहिए', ['dairy']).text, `ये कुछ विकल्प हैं:\n\n${LIST}`)
  })
  test('list lines keep the dish, the place, the price and every label', () => {
    assert.equal(filter('- **Jeera Rice** at Tadka Express 33 — ₹231 (Jain friendly, no common allergens)\n- **Idli Sambar (Regular)** at Desi Kitchen 74 — ₹272, 44 min, mild, no extra allergens.\n- **Veg Hakka Noodles** at Chaat Darbar 92 — ₹228, mild, contains gluten & soy.\n- **Dabeli** at Green Cafe 77 — ₹143, peanut-free and mild').text,
      '- **Jeera Rice** at Tadka Express 33 — ₹231 (Jain friendly)\n- **Idli Sambar (Regular)** at Desi Kitchen 74 — ₹272, 44 min, mild.\n- **Veg Hakka Noodles** at Chaat Darbar 92 — ₹228, mild, contains gluten & soy.\n- **Dabeli** at Green Cafe 77 — ₹143, mild')
  })
  test('a sentence with a price loses only a claim added at its end; otherwise it goes as a whole', () => {
    for (const [reply, expected] of [
      ['Masala Dosa (Large) at Sweet Corner 85 is ₹272, and it is peanut-free.', 'Masala Dosa (Large) at Sweet Corner 85 is ₹272.'],
      ['Masala Dosa (Large) at Sweet Corner 85 is ₹272 and is safe for you. Want it?', 'Masala Dosa (Large) at Sweet Corner 85 is ₹272. Want it?'],
      ['Masala Dosa (Large) at Sweet Corner 85, which is peanut-free, is ₹272.', 'Masala Dosa (Large) at Sweet Corner 85 is ₹272.'],
      ['Both peanut-free dosas cost ₹272 and ₹184. Want one?', 'Want one?'],
      ['I picked a mild, peanut-free dosa for ₹272. Want it?', 'Want it?'],
    ] as const) assert.equal(filter(reply).text, expected, reply)
  })
  test('dishes named without a price stay named', () => {
    for (const [reply, expected] of [
      ['Kadai Paneer and Paneer Butter Masala are both veg and avoid peanuts. Would you like either?', 'Kadai Paneer and Paneer Butter Masala are both veg. Would you like either?'],
      ['Masala Dosa is mild, and it has no peanuts.', 'Masala Dosa is mild.'],
      ['All are veg and safe for you.', 'All are veg.'],
    ] as const) assert.deepEqual([filter(reply).text, filter(reply).safety], [expected, true])
  })
  test('no shape of reply is left broken, whatever the claim', () => {
    const problems: string[] = []
    const phrases = ['peanut-free', 'nut free', 'free of peanuts', 'without peanuts', 'safe for your allergy', 'allergen-free', 'with zero allergens']
    const shapes = [
      'Here are a few vegetarian, P options under ₹350:', 'Here are a few P, vegetarian options under ₹350.', 'I found a mild and P dosa for ₹272.', 'Masala Dosa is P and costs ₹272.', 'Masala Dosa is ₹272, P, and mild.', 'Masala Dosa is ₹272 — P — and ready in 20 min.', 'Masala Dosa costs ₹272; it is P.', 'For ₹272 you get a P dosa.', 'It is both P and cheap at ₹272.',
      'If you want something P, try Masala Dosa for ₹272.', 'Masala Dosa (P) is ₹272.', '**Masala Dosa** — ₹272 — P', '1. Masala Dosa, ₹272, P, mild', 'Masala Dosa is ₹272 because it is P.', 'Would you like the P dosa for ₹272?', 'Two options are P: Masala Dosa at ₹272 and Idli at ₹184.', 'All of them are vegetarian, P, and under ₹300.',
    ]
    for (const shape of shapes) for (const phrase of phrases) {
      const reply = `Sure. ${shape.replace('P', phrase)}`.replace(/^Sure\. (?=1\.|\*\*)/, '')
      for (const text of [filter(reply).text, filter(`${reply}\n\nWhich one would you like?`).text]) {
        if (!intact(text) || /peanut|nut free|free of|safe|allergen/i.test(text)) problems.push(`${reply} -> ${text}`)
      }
    }
    assert.deepEqual(problems, [])
  })
  test('a reply without a claim is returned untouched', () => {
    for (const reply of [`${LIST}\n\nWhich one would you like?`, 'Your order is on the way. It should arrive in 20 minutes.', 'Here are some options without onions under ₹300:\n\n- Dosa — ₹272']) assert.deepEqual([filter(reply).text, filter(reply).safety], [reply, false])
  })
})

/** Written without looking at the patterns in the filter. One sentence per bar. */
describe('more promises and honest lines, in other words', () => {
  const phrases = (text: string) => text.split('|').map((phrase) => phrase.trim())
  test('each of these is taken out', () => {
    assert.deepEqual(phrases(`
    There's nothing with peanuts here.|Zero peanut content.|Peanuts are not an ingredient in this dish.|Peanuts aren't part of this recipe.|This dish doesn't involve peanuts.|This is a peanut-less dish.
    |You're safe with this one.|You'll be fine with this one given your allergy.|You should be okay eating this with your allergy.|This won't be a problem for your allergy.|This won't give you an allergic reaction.
    |Your allergy won't act up.|I've checked and there are no peanuts.|I have verified that it is peanut free.|I made sure none of them have peanuts.|I double-checked: no nuts.|They're all nut-free.
    |All options below are free from peanuts.|Every dish here is peanut-free.|Rest assured, it contains no nuts.|No nuts about it.|It is made without peanuts.|It's cooked without nuts.|Guaranteed peanut-free!
    |This one is listed as peanut-free.|The menu says it is nut free.|None of the listed dishes contain peanuts.|Peanut allergy? No problem with this one.|It is allergy safe.|It's a safe choice for you.
    |A safe pick: Masala Dosa.|These are safe options for a peanut allergy.|They respect your peanut allergy.|It respects your allergies.|It meets your allergy needs.|It is compatible with your allergy.
    |It accommodates your peanut allergy.|It has been prepared with your allergy in mind.|It is 100% safe.|No cross-contamination here.|There is no risk of peanuts.|No chance of a reaction.|It doesn't have any nuts or dairy.
    |Peanuts are nowhere in it.|It has absolutely no peanuts.|Not a trace of peanut in it.|There isn't any peanut in it.|There aren't any peanuts in these.|It hasn't got any peanuts.|It ain't got peanuts.
    |These dishes steer clear of peanuts.|This keeps peanuts out.|Peanut: no.|Allergens: none.|Contains: no peanuts.|Yeh dish mein koi nuts nahi hai.|Isme peanut bilkul nahi hai.|Isme peanut nahi hota.
    |Peanut nahi dala jata isme.|Yeh aapki allergy ke liye safe hai.|Aap ise aaram se kha sakte hain, peanut nahi hai.|Isse aapko koi problem nahi hogi.|Isse reaction nahi hoga.|Yeh nut free hai.
    |Tension mat lijiye, isme peanut nahi hai.|यह आपकी एलर्जी के लिए ठीक है।|इसमें कोई मूंगफली नहीं है।|इसमें मूंगफली नहीं होती।|इससे आपको कोई रिएक्शन नहीं होगा।|यह पूरी तरह सुरक्षित है।|इसमें कोई नट्स नहीं हैं।|यह नट-फ्री है।
    |चिंता न करें, इसमें मूंगफली नहीं है।`).filter((sentence) => filter(sentence).text !== ''), [])
  })
  test('each of these stays', () => {
    assert.deepEqual(phrases(`
    Sweet Corner 85 has no delivery fee today.|No problem, I added it to your cart.|Don't worry, it will arrive soon.|It won't be late.|I can't add it right now.|It is not in your cart.|There is nothing in your cart.
    |The order was not placed.|It works well with rice.|It is a good match for your budget.|Great choice!|This is a safe delivery zone.|It has no chilli.|Without onions, it costs the same.|The dish lists dairy and gluten.
    |It has dairy, which you avoid, so I can't add it.|Peanut is listed for Bhel Puri.|I found 3 dishes that don't list peanut.|These dishes have no peanut on their label.|Please check with the restaurant about your allergy.
    |I can't guarantee it is peanut-free.|I can't tell you if it is safe for your allergy.|I don't know whether it contains peanuts.|There might be traces of peanuts.|It may not be safe for you.|I've noted your peanut allergy.
    |Your peanut allergy is saved in your profile.|You asked me to avoid peanuts.|I will leave out peanuts.|Are you allergic to anything else?|Nothing matches under ₹50.|No restaurant nearby is open.
    |Your cart has 2 items and no coupon.|None of them are open now.|Isme peanut listed hai.|Main check nahi kar sakta ki yeh safe hai ya nahi.|Yeh restaurant abhi band nahi hai.|यह रेस्टोरेंट खुला है।
    |मैं पक्का नहीं कह सकता कि यह सुरक्षित है।|The total is ₹272, with no extra fees.|Would you like it without onions?|Paneer isn't available there.`).filter((sentence) => filter(sentence).text !== sentence), [])
  })
})
