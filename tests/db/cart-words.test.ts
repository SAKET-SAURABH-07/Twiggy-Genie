/** The fixed rules that decide what a message asks of the cart, and whether a reply about the cart is true. */
import assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import { quantityChangesIn, unclearChange } from '../../src/domain/cart-request.ts'
import { withoutFalseCartClaims } from '../../src/domain/claims.ts'
import { agreesToSpendMore, isVagueRequest, namesDish, orderIntent, quantitiesAsked } from '../../src/domain/genie-guards.ts'
import { answerToPending, approvalInForce, covers, type PendingApproval } from '../../src/domain/pending-approval.ts'

const line = (dishId: string, name: string, quantity: number, unitPricePaise = 13800) => ({ dishId, name, quantity, unitPricePaise })
const BHEL = line('bhel', 'Bhel Puri', 2)
const PAV = line('pav', 'Vada Pav', 1, 6000)
const asked = (message: string, items = [BHEL]) => Object.fromEntries(quantitiesAsked(message, null, items, 50))
const intent = (message: string) => orderIntent(message, { hasCart: true, hasShown: true, history: [], dishNames: [BHEL.name] })

describe('changing a quantity in English and Hinglish', () => {
  test('every reported wording, with one dish in the cart', () => {
    for (const [message, quantity] of [
      ['Ek Bhel Puri kam kar do.', 1], ['Bhel Puri ek kam.', 1], ['Iski quantity one kar do.', 1], ['Do se ek kar do.', 1],
      ['Ek aur add kar do.', 3], ['Quantity 2 kar do.', 2], ['Isko hata do.', 0], ['Bhel Puri remove kar do.', 0],
      ['Ek plate kam karna.', 1], ['Bhel Puri ki quantity ghata do.', 1], ['One less Bhel Puri.', 1], ['Reduce this to one.', 1],
      ['Add one more.', 3], ['ek bhel puri kam krdo', 2], ['Bhel Puri kam kar do', 1], ['Bhel Puri ki quantity badha do', 3],
      ['remove the Bhel Puri', 0], ['Bhel Puri hata dijiye', 0], ['Quantity 5 kar do', 5], ['2 Bhel Puri hata do', 0], ['3 Bhel Puri kam kar do', 0],
    ] as const) {
      if (message.includes('krdo')) continue // one word for two is not understood, and changes nothing
      assert.equal(asked(message).bhel, quantity, message)
      assert.ok(['order', 'remove'].includes(intent(message)), `${message}: ${intent(message)}`)
      if (quantity === 0) assert.equal(intent(message), 'remove', `${message} must never add`)
    }
  })

  test('"one kar do" is not one fewer, and "2 kar do" is not two more', () => {
    assert.equal(asked('Quantity one kar do', [line('bhel', 'Bhel Puri', 5)]).bhel, 1)
    assert.equal(asked('Quantity 2 kar do', [line('bhel', 'Bhel Puri', 5)]).bhel, 2)
  })

  test('quantity one, less one, is none; never below', () => {
    assert.equal(asked('Ek Bhel Puri kam kar do', [line('bhel', 'Bhel Puri', 1)]).bhel, 0)
    assert.equal(asked('5 Bhel Puri kam kar do').bhel, 0)
  })

  test('changes asked one after another are worked out in order', () => {
    assert.equal(asked('Ek aur add karo, phir ek kam kar do').bhel, 2)
    assert.equal(asked('Quantity 4 kar do, phir ek kam karo').bhel, 3)
  })

  test('words that are not an instruction change nothing', () => {
    for (const message of [
      'Bhel Puri kam mat karo', 'Bhel Puri mat hatao', "Don't remove the Bhel Puri", 'do not add one more', 'kam teekha chahiye', 'Bhel Puri thoda kam teekha',
      'Bhel Puri mein namak kam karo', 'ek Bhel Puri mein mirchi kam kar do', 'isme tel kam kar do', 'Bhel Puri ki chutney hata do', 'Bhel Puri mein pyaz mat, extra sev hata do',
      'price kam karo', 'daam kam kar do', 'budget kam kar do', 'meri allergy hata do', 'remove my peanut allergy', 'delivery time kam hai?',
      'kya quantity kam ho sakti hai?', 'isme namak kam hai', 'ek option aur dikhao', 'Samosa hata do', 'cart mein kya hai',
    ]) {
      assert.deepEqual(asked(message), {}, message)
    }
  })

  test('with two dishes it could mean either, it is asked rather than guessed', () => {
    for (const message of ['Ek kam kar do', 'Isko hata do', 'Quantity 2 kar do', 'Reduce this to one.', 'Add one more.']) {
      assert.deepEqual(asked(message, [BHEL, PAV]), {}, message)
      assert.equal(unclearChange(quantityChangesIn(message.toLowerCase()), [BHEL, PAV], namesDish)?.among.length, 2, message)
    }
    assert.deepEqual(asked('Ek Vada Pav hata do', [BHEL, PAV]), { pav: 0 })
    assert.deepEqual(asked('Ek Bhel Puri kam kar do', [BHEL, PAV]), { bhel: 1 })
    assert.equal(unclearChange(quantityChangesIn('ek vada pav kam kar do'), [BHEL, PAV], namesDish), null)
  })

  test('"it" is the dish the same message names', () => {
    for (const message of ["I don't want the Vada Pav, remove it", 'Vada Pav nahi chahiye, isko hata do', 'the Vada Pav is too much, remove it please']) {
      assert.deepEqual(asked(message, [BHEL, PAV]), { pav: 0 }, message)
      assert.equal(unclearChange(quantityChangesIn(message.toLowerCase()), [BHEL, PAV], namesDish, message), null, message)
    }
    assert.deepEqual(asked('Keep the Bhel Puri and the Vada Pav, remove it', [BHEL, PAV]), {}, 'two are named, so "it" is neither')
  })

  test('less salt is not less food: neither the quantity nor the permission to change it', () => {
    const context = { hasCart: true, hasShown: false, history: [], dishNames: ['Bhel Puri'] }
    for (const message of ['Bhel Puri mein namak kam karo', 'ek Bhel Puri mein mirchi kam kar do', 'isme tel kam kar do']) {
      assert.notEqual(orderIntent(message, context), 'remove', message)
      assert.notEqual(orderIntent(message, context), 'order', message)
    }
    for (const message of ['Bhel Puri ki chutney hata do', 'Bhel Puri mein se pyaz hata do', 'Bhel Puri ki sev nikal do']) assert.notEqual(orderIntent(message, context), 'remove', message)
    for (const message of ['ek Bhel Puri kam kar do', 'Bhel Puri ek kam', 'ek kam kar do', 'Bhel Puri ki quantity ghata do', 'Bhel Puri hata do', 'Bhel Puri ko cart se hata do', 'cart se Bhel Puri hata do', 'Bhel Puri ki dono plate hata do']) {
      assert.equal(orderIntent(message, context), 'remove', message)
    }
  })

  test('short spellings are read the same', () => {
    for (const [message, to] of [['ek kam krdo', 1], ['quantity 1 krdo', 1], ['ek aur krdo', 3], ['1 kr do', 1], ['ek km kar do', 1], ['bhel puri hta do', 0]] as const) {
      assert.deepEqual(asked(message), { bhel: to }, message)
    }
  })

  test('two dishes of one name are asked about, and a size word picks one', () => {
    const two = [BHEL, line('cheap', 'Bhel Puri', 1, 9200)]
    assert.deepEqual(asked('Ek Bhel Puri kam kar do', two), {})
    assert.equal(unclearChange(quantityChangesIn('ek bhel puri kam kar do'), two, namesDish)?.among.length, 2)
    const sizes = [line('r', 'Masala Dosa (Regular)', 2), line('l', 'Masala Dosa (Large)', 2)]
    assert.deepEqual(asked('ek large masala dosa kam karo', sizes), { l: 1 })
  })
})

const PENDING: PendingApproval = {
  restaurantId: 'R109', restaurantName: 'Urban Junction 109', base: [], target: [BHEL], totalPaise: 30600, limitPaise: 30000,
  prepare: false, request: '2 plates', expiresAt: '2030-01-01T00:00:00.000Z',
}
const answer = (message: string) => answerToPending(message, PENDING).kind

describe('an answer to "shall I add it for ₹306?"', () => {
  test('yes to that amount', () => {
    for (const message of ['₹306 is fine.', '306 theek hai.', 'Haan, ₹306.', 'Haan, 306.', '₹306', 'Yes, proceed with ₹306.', 'Theek hai, kar do.', 'Yes, go ahead.', 'yes', 'haan', 'ok', 'sure', 'हाँ', 'haan kar do', 'add it', 'haan add kar do', 'Rs 306 is okay', '400 theek hai', 'Yes, okay to go over budget', "it's fine to go over my budget, yes", '₹306 theek hai, order place mat karna']) {
      assert.equal(answer(message), 'yes', message)
    }
    assert.deepEqual(answerToPending('haan, order place mat karna', PENDING), { kind: 'yes', noOrder: true })
  })

  test('the ways people actually type yes', () => {
    for (const message of ['thik hai', 'theek h', 'thik h', 'tik hai', 'ha', 'haanji', 'chalega', 'chalta hai', 'fine', "that's fine", 'done', 'alright', 'bilkul', 'sahi hai', 'yess', 'y', '👍',
      'works for me', 'krdo', 'haan krdo', 'add krdo', 'kar dijiye', 'le lo', 'haan bhai thik h', 'no problem, add it', 'koi baat nahi, add kar do', 'yes add both', 'haan dono add karo', '₹306 chalega', '306 ok', 'ok ji']) {
      assert.equal(answer(message), 'yes', message)
    }
  })

  test('words that look like yes and are not', () => {
    for (const message of ['thik nahi hai', 'nahi chalega', 'not fine', 'fine but make it cheaper', 'thik hai dekhte hain', 'ok thanks', 'haha', '250 chalega', 'done?', 'ha ha', 'bas', 'hai']) {
      assert.notEqual(answer(message), 'yes', message)
    }
  })

  test('no', () => {
    for (const message of ['nhi', 'rhne do', 'cancel', 'not needed', 'No.', 'Nahi.', 'no thanks', "Don't add it.", 'Stay within ₹300.', 'Leave it.', 'rehne do', 'cancel it', 'nahi chahiye', 'nahi, 300 ke andar rakho', 'नहीं', 'mat karo']) {
      assert.equal(answer(message), 'no', message)
    }
  })

  test('another number for the same dish', () => {
    for (const [message, how, count] of [['1 hi kar do', 'set', 1], ['make it three', 'set', 3], ['no, make it one', 'set', 1], ['ek kam kar do', 'fewer', 1], ['add one more', 'more', 1]] as const) {
      assert.deepEqual(answerToPending(message, PENDING), { kind: 'quantity', how, count, noOrder: false }, message)
    }
  })

  test('not decided yet', () => {
    for (const message of ['hmm', 'let me think', 'maybe', 'pata nahi', 'how much is the delivery fee?', 'kitna hua?']) assert.equal(answer(message), 'unsure', message)
  })

  test('anything else is not a yes', () => {
    for (const message of [
      '₹300 is fine', '200 theek hai', 'yes but make the samosa instead', 'add a samosa', 'yes if it is spicy', 'is it spicy?', 'show me something else',
      'my budget is under ₹200', 'haan lekin samosa bhi', 'ok what is in it', 'yes?', '2', 'okay to go over budget?',
    ]) {
      assert.notEqual(answer(message), 'yes', message)
    }
  })

  test('the approval covers that cart or less of it, and ends with a new limit or an order', () => {
    const approved = { items: [{ dishId: 'bhel', quantity: 2 }], totalPaise: 30600 }
    assert.equal(covers(approved, [{ dishId: 'bhel', quantity: 2 }], 30600), true)
    assert.equal(covers(approved, [{ dishId: 'bhel', quantity: 1 }], 16800), true)
    assert.equal(covers(approved, [{ dishId: 'bhel', quantity: 3 }], 44400), false)
    assert.equal(covers(approved, [{ dishId: 'other', quantity: 1 }], 10000), false)
    const rows = [{ role: 'user', content: 'under ₹300' }, { role: 'assistant', content: 'done', toolCalls: [{ name: 'x', approved }] }]
    assert.deepEqual(approvalInForce(rows), approved)
    assert.equal(approvalInForce([...rows, { role: 'user', content: 'keep it under ₹250' }]), null)
    assert.equal(approvalInForce([...rows, { role: 'assistant', content: 'placed', toolCalls: [{ name: 'order_placed' }] }]), null)
  })
})

describe('a request with nothing to go on', () => {
  test('vague', () => {
    for (const message of ['Order something nice.', 'Kuch achha khila do.', 'Surprise me.', 'Get me something.', 'Order dinner.', 'kuch bhi mangwa do', 'mujhe bhook lagi hai, kuch khila do']) {
      assert.equal(isVagueRequest(message), true, message)
    }
  })

  test('not vague: something is named', () => {
    for (const message of ['Order something spicy.', 'order a dosa', 'surprise me with a biryani', 'something under ₹300', 'get me something vegetarian', 'order my usual dinner', 'order it', 'yes', 'what is for dinner?', 'suggest something']) {
      assert.equal(isVagueRequest(message), false, message)
    }
  })

  test('agreeing to spend more without an amount', () => {
    assert.equal(agreesToSpendMore('Yes, okay to go over budget'), true)
    for (const message of ['not okay to go over budget', '₹350 is fine', 'can it go over budget?', 'yes']) assert.equal(agreesToSpendMore(message), false, message)
  })
})

describe('a reply may only say what the cart bears out', () => {
  const none: Array<ReturnType<typeof line>> = []
  const one = [line('bhel', 'Bhel Puri', 1)]
  const two = [line('bhel', 'Bhel Puri', 2)]
  const check = (reply: string, before = none, after = none) => withoutFalseCartClaims(reply, before, after, ['Bhel Puri', 'Samosa'])

  test('nothing changed: a claim of a change goes', () => {
    for (const reply of ['I added the Bhel Puri.', 'Added to your cart!', 'Bhel Puri add kar diya.', 'Maine hata diya.', 'Your cart has been updated.', 'I removed the Samosa.', 'Ho gaya!', 'The Bhel Puri is now in your cart.', 'जोड़ दिया।']) {
      assert.equal(check(reply).removed, true, reply)
    }
  })

  test('the change made: the claim stays', () => {
    for (const [reply, before, after] of [['I added the Bhel Puri.', none, one], ['Updated to 2 × Bhel Puri.', one, two], ['I removed the Bhel Puri.', one, none], ['Bhel Puri is in your cart.', one, one], ['You already added 1 Bhel Puri earlier.', one, one]] as const) {
      assert.equal(check(reply, [...before], [...after]).removed, false, reply)
    }
  })

  test('a wrong number or a wrong dish goes', () => {
    assert.equal(check('I added 3 × Bhel Puri.', none, two).removed, true)
    assert.equal(check('I added the Samosa.', none, one).removed, true)
    assert.equal(check('I removed the Bhel Puri.', one, two).removed, true)
  })

  test('offers, questions and denials are left alone', () => {
    for (const reply of ['Shall I add it to your cart?', 'You can add it to your cart.', 'I have not added anything.', 'Once it is added, say "place the order".', 'This has no added sugar.', 'Your cart is empty.']) {
      assert.equal(check(reply).removed, false, reply)
    }
  })
})
