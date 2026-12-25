/** What a message says about the cart: exact quantities, what is held back, and words that are not allergies. */
import assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import { restrictionsIn } from '../../src/domain/chat-restrictions.ts'
import * as guards from '../../src/domain/genie-guards.ts'

const BHEL = { dishId: 'B', name: 'Bhel Puri', quantity: 1 }
const cart = { hasCart: true, hasShown: true, history: [] }
const wants = (message: string, items = [BHEL], previous: string | null = null) => Object.fromEntries(guards.quantitiesAsked(message, previous, items, 50))

describe('quantities a customer states', () => {
  test('setting one is not adding, in the order it was asked', () => {
    for (const [message, quantity] of [
      ['Haan, quantity 2 kar do. Sirf ek baar add karna.', 2], ['Existing Bhel Puri ki quantity 2 kar do. Koi nayi dish add mat karna.', 2],
      ['Haan, Bhel Puri ki existing quantity 2 kar do. Koi nayi dish add mat karna. Is instruction ko final confirmation samjho aur updated cart dikhao. Order place mat karna.', 2],
      ['Ek aur Bhel Puri add karo, phir quantity 1 kar do.', 1], ['ek aur bhel puri', 2], ['one more please', 2], ['set the quantity of Bhel Puri to 3', 3], ['make it two', 2], ['increase it to 3', 3],
      ['Bhel Puri 2 kar do', 2], ['quantity do kar do', 2], ['add kar do aur quantity 3 kar do', 3], ['quantity 1 se 2 kar do', 2], ['क्वांटिटी 2 कर दो', 2],
    ] as const) assert.deepEqual(wants(message), { B: quantity }, message)
    for (const message of ['Quantity 1 kar do', 'Bhel Puri ek kam kar do', 'remove one', 'reduce by 1', 'sirf 1 rakho']) assert.deepEqual(wants(message, [{ ...BHEL, quantity: 2 }]), { B: 1 }, message)
  })

  test('questions, prices, refusals and other dishes state none', () => {
    for (const message of ['abhi quantity 1 hai', 'kya quantity 2 ho sakti hai?', 'quantity 2 mat karo', 'make it under 200', 'spice level 3 kar do', 'ek aur dosa add karo', 'add two dosas', 'show me 2 options', 'one more option', 'deliver it in 30 min', 'should I make it 2?', 'make it for 2', 'keep it under 2', 'deliver it at 2', 'one more thing', 'order number 2 kahan hai', 'dono 2 kar do', '2 log ke liye karo', 'dosa ki quantity 2 kar do'])
      assert.deepEqual(wants(message), {}, message)
  })

  test('with several dishes, only a change that names one counts', () => {
    const items = [BHEL, { dishId: 'L', name: 'Bhel Puri (Large)', quantity: 1 }, { dishId: 'D', name: 'Masala Dosa', quantity: 1 }]
    assert.deepEqual(wants('quantity 2 kar do', items), {})
    assert.deepEqual(wants('Bhel Puri large 3 kar do', items), { L: 3 })
    assert.deepEqual(wants('Masala Dosa 2 kar do aur bhel puri large 4 kar do', items), { D: 2, L: 4 })
  })

  test('a yes takes the one quantity Genie offered, never one of two', () => {
    assert.deepEqual(wants('haan', [BHEL], 'Kya aap Bhel Puri ki quantity 2 karna chahte hain?'), { B: 2 })
    assert.deepEqual(wants('haan kar do, order place mat karna', [BHEL], 'Kya main quantity 2 kar doon?'), { B: 2 })
    assert.deepEqual(wants('yes', [BHEL], 'Shall I change the quantity to 2?'), { B: 2 })
    for (const [answer, question] of [['haan', 'Kya aap quantity 2 karna chahte hain, ya 1 hi rakhni hai?'], ['no', 'Shall I change the quantity to 2?'], ['nahi', 'Kya main quantity 2 kar doon?']] as const) {
      assert.deepEqual(wants(answer, [BHEL], question), {}, `${question} ${answer}`)
    }
  })
})

describe('what a message holds back', () => {
  const kind = (message: string) => guards.orderIntent(message, cart)
  test('not ordering yet does not stop the change that was asked for', () => {
    for (const message of ['Bhel Puri add karo. Abhi order place mat karna.', 'quantity 2 kar do, order mat karna', 'quantity 2 kar do order place mat karna', "Add a dosa, but don't order anything yet", 'make it 2 but do not place the order', 'Never place the order until I say so. Make it 2.']) {
      assert.equal(kind(message), 'order', message)
      assert.equal(guards.heldBack(message).noOrder, true, message)
    }
    assert.equal(kind('dosa hata do, order mat karna'), 'remove')
    assert.equal(guards.heldBack("Set Bhel Puri to 2. Don't add anything else.").noNewDish, true)
    assert.equal(guards.heldBack('Order prepare karo, lekin place mat karna').noOrder, false, 'they still want it prepared')
  })
  test('saying no to the dish itself still stops everything', () => {
    for (const message of ["Don't add it", "Don't add anything to my cart yet.", 'add mat karo', 'Bhel Puri mat add karo, bas batao', 'Bhel puri add mat karna', 'order mat karo', '2 dosa order mat karo', 'order mat karna, sirf menu dikhao', "suggest a dosa but don't add it", "I want a dosa. Don't order yet.", 'Dosa ke baare mein batao, order place mat karna'])
      assert.equal(kind(message), 'browse', message)
  })
  test('an amount can be agreed to without ordering', () => {
    assert.equal(guards.amountAgreed('₹306 theek hai. Order place mat karna'), 30600)
    for (const message of ['₹306 theek nahi hai', '₹306 theek hai?', '₹306 mat karo']) assert.equal(guards.amountAgreed(message), null, message)
  })
})

describe('warnings', () => {
  const named = (message: string) => restrictionsIn(message, null).statements.map((s) => (s.type === 'unspecified' ? '?' : s.word))
  test('"saved" and "preferences" are not allergies, and a real one beside them is never lost', () => {
    for (const message of ['understand my vegetarian preferences and saved allergies, recommend a meal', 'my saved allergies', 'respect my saved allergies and preferences', 'apply preferences and saved allergies']) assert.deepEqual(named(message), [], message)
    assert.deepEqual(named('my kiwi and saved allergies'), ['kiwi'])
    assert.deepEqual(named('my dragonfruit and saved allergies'), ['dragonfruit'])
    assert.deepEqual(named('my saved peanut and kiwi allergies'), ['peanut', 'kiwi'])
    assert.deepEqual(named('existing peanut allergy'), ['peanut'])
    assert.deepEqual(named('I have an allergy'), ['?'])
  })
  const WARNING = 'Main dishes ko kiwi ke liye check nahi kar sakta: restaurant ke data mein yeh jaankari nahi hai. Isliye kisi dish ko safe nahi keh sakta, aur order se pehle aapse dobara poochunga. Ingredients aur cross-contact ke liye restaurant se pooch lijiye.'
  test('the server’s own warning is not read as a promise, and a copy of it is taken out', () => {
    assert.equal(guards.withoutUnprovenClaims(WARNING, 'quantity 2 kar do', ['dairy']).safety, false)
    assert.equal(guards.withoutUnprovenClaims('Yeh dish aapke liye safe hai.', 'quantity 2 kar do', ['dairy']).safety, true)
    assert.equal(guards.withoutServerNotices(`Ho gaya.\n\n${WARNING}\n\nAur kuch?`), 'Ho gaya.\n\nAur kuch?')
    assert.equal(guards.withoutServerNotices(`Ho gaya. ${guards.tracesNotice('Hinglish')}`), 'Ho gaya.')
    assert.equal(guards.withoutServerNotices('Ho gaya.'), 'Ho gaya.')
  })
})
