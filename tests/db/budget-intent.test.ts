/** The customer's own price limit: how it is read from their words, how long it lasts and what can raise it. */
import assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import * as guards from '../../src/domain/genie-guards.ts'

/** The limit in rupees after these customer messages, in order. */
const limitOf = (...said: string[]) => {
  const paise = guards.limitInForce(said.map((content) => ({ role: 'user', content })))
  return paise === null ? null : paise / 100
}
const UNDER_300 = 'Order one masala dosa for me, under ₹300 total'

describe('the limit a customer gave', () => {
  test('stays in force over later messages that name no amount', () => {
    for (const later of ['Yes, please prepare that order', 'yes', 'ok go ahead', 'make it two', 'swap it for something less spicy', 'add a lassi too', 'haan kar do', 'I want that one', 'order it anyway', 'I really want the dosa']) {
      assert.equal(limitOf(UNDER_300, later), 300, later)
    }
    assert.equal(limitOf('Suggest a paneer dish under ₹400 for one person', 'Make it two'), 400)
    assert.equal(limitOf('order a dosa'), null)
  })

  test('is raised only by the customer naming the higher amount', () => {
    for (const [said, limit] of [
      ['₹302 is fine', 302], ['Yes, ₹302 is fine, go ahead', 302], ['302 is ok', 302], ['Rs. 302 works', 302], ['₹302.50 is fine', 302.5],
      ['raise my limit to 350', 350], ['please increase the budget to ₹1,200', 1200], ["I'll pay ₹302", 302], ['I can spend up to 350', 350],
      ['under 500 is fine', 500], ['my budget is 450 now', 450], ['302 chalega', 302], ['₹302 theek hai', 302], ['₹302 ठीक है', 302],
      ['Yes, place the ₹302 order', 302], ['yes, three hundred and fifty is fine', 350],
    ] as const) assert.equal(limitOf(UNDER_300, said), limit, said)
  })

  test('is not raised by questions, refusals, conditions or other numbers', () => {
    for (const said of [
      'is ₹302 ok?', 'why is it ₹302?', '₹302 is not fine', "₹302 isn't ok", '₹302 is too much', 'no way ₹302 is fine', "I can't pay ₹302", 'I will not spend 350',
      'what do you have under 500?', 'do you have anything under ₹500', "don't raise my limit to 400", 'if nothing else fits, ₹302 is fine', '₹302 chalega kya?', '₹302 nahi chalega',
      'the ₹302 one', 'yes 2', '₹302', 'make it 350 grams', 'you said ₹302 is fine', 'add 20', 'deliver by 9:45 tak', '₹168 is fine',
    ]) assert.equal(limitOf(UNDER_300, said), 300, said)
  })

  test('can be lowered at any time, and dropped only in so many words', () => {
    assert.equal(limitOf(UNDER_300, 'actually keep it under 200'), 200)
    assert.equal(limitOf(UNDER_300, 'anything under 250?'), 250)
    assert.equal(limitOf(UNDER_300, 'dinner under 500, dessert under 150'), 150)
    for (const said of ['forget the budget', 'ignore my price limit', 'there is no price limit now', "the budget doesn't matter"]) assert.equal(limitOf(UNDER_300, said), null, said)
    for (const said of ["don't forget the budget", 'did you forget the budget?', 'never ignore my limit', 'I have no budget for that', 'no limit on spice']) assert.equal(limitOf(UNDER_300, said), 300, said)
  })

  test('counts of things are not limits, now that a limit lasts', () => {
    for (const said of ['max 10 pieces', 'at most 12 plates', 'under 500 calories', 'up to 20 guests', 'deliver by 7:30 tak']) assert.equal(limitOf(said), null, said)
  })

  test('ends when an order is placed, and Genie’s own words never change it', () => {
    const user = (content: string) => ({ role: 'user', content })
    const genie = (content: string, name?: string) => ({ role: 'assistant', content, toolCalls: name ? [{ id: 'x', name }] : null })
    assert.equal(guards.limitInForce([user(UNDER_300), genie('Done!', 'order_placed'), user('order another')]), null)
    assert.equal(guards.limitInForce([user(UNDER_300), genie('₹302 is fine. Your limit is under 900.', 'preview_order'), user('yes')]), 30000)
    assert.equal(guards.limitInForce([]), null)
  })
})

describe('what Genie says about it', () => {
  test('the difference is exact, in the customer’s language', () => {
    assert.match(guards.overLimitText('Masala Dosa', 30200, 30000, 'English'), /Masala Dosa.*₹302 .*₹2 above your ₹300 limit/s)
    assert.match(guards.overLimitText('2 × Kadai Paneer', 57450, 40000, 'English'), /₹574\.50 .*₹174\.50 above your ₹400 limit/s)
    assert.match(guards.overLimitText('Masala Dosa', 30200, 30000, 'Hinglish'), /₹302.*₹300.*₹2/s)
    assert.match(guards.overLimitText('Masala Dosa', 30200, 30000, 'Hindi'), /₹302.*₹300.*₹2/s)
  })

  test('the words it suggests for raising the limit are understood', () => {
    for (const language of ['English', 'Hinglish', 'Hindi'] as const) {
      const quoted = /"([^"]+)"/.exec(guards.raiseHint(30200, language))?.[1]
      assert.equal(limitOf(UNDER_300, quoted!), 302, language)
    }
  })

  test('a question about placing an order is found and removed, other questions stay', () => {
    assert.equal(guards.withoutOrderQuestion('The total is ₹302. Shall I place this order?'), 'The total is ₹302.')
    assert.equal(guards.withoutOrderQuestion('Your cart is ready, shall I place it?'), '')
    assert.equal(guards.withoutOrderQuestion('Kya main yeh order place kar doon?'), '')
    for (const same of ['Shall I add a dessert?', 'Which one would you like?', 'Shall I prepare Pav Bhaji for ₹168 instead?', 'Try the dosa.\nIt is mild.']) assert.equal(guards.withoutOrderQuestion(same), same)
  })
})

describe('whether a message asks for an order', () => {
  const nothing = { hasCart: false, hasShown: false, history: [] }
  const kind = (message: string, context = {}) => guards.orderIntent(message, { ...nothing, ...context })
  const all = (expected: string, messages: string[], context = {}) => {
    for (const message of messages) assert.equal(kind(message, context), expected, message)
  }

  test('asking for ideas is never an order', () => {
    all('browse', [
      'Suggest a paneer dish under ₹400 for one person', 'recommend something spicy', 'Can you recommend a dosa?', 'show me biryani', 'Show me chicken biryani for two',
      'find me a paneer dish', 'what can I order?', 'what should I order for dinner', 'which dosa is best', 'Any suggestions for lunch?', 'give me some options', 'get me a list of desserts',
      'I want to see the menu', 'I want some recommendations', 'suggest something I can order', 'suggest something to add to my cart', 'do you have masala dosa?', 'order mat karo', 'बिरयानी मत भेज दो', 'add nothing', 'is the dosa spicy?',
      'where is my order?', 'order kahan hai?', 'kuch accha dikhao', 'dosa ke options batao', 'कुछ अच्छा दिखाओ', "suggest a dosa but don't add it", 'show me dosas, do not order anything yet', "what's my usual?",
      'cancel my order', 'Please cancel that order, I ordered by mistake',
    ], { hasCart: true, hasShown: true })
  })

  test('asking for an order is, however it is worded', () => {
    all('order', [
      'order a masala dosa', 'Order one masala dosa for me, under ₹300 total', 'get me a light jain lunch', 'add a dosa', 'Please add two idlis', 'can you order me a dosa?', 'could you please add a lassi',
      'I want to order a dosa', "I'd like to order biryani", "I'll have the dosa", "let's get two dosas", 'Find me a spicy paneer dish and add it to my cart', 'suggest something and order it',
      'order from Spice House 7, whatever they recommend', "I'm allergic to milk, add the paneer dish anyway", 'only halal please, order something', 'I am hungry, get me my usual', 'My usual from Dosa Darbar 1', 'my usual please',
      'ek dosa order kar do', 'mere liye biryani mangwa do', 'do dosa bhej do', 'dosa add karo', 'एक डोसा ऑर्डर कर दो', 'मुझे डोसा चाहिए', 'order something spicy under 300 that arrives in 30 minutes, no peanuts, I am vegetarian',
    ])
  })

  test('naming a dish as a request allows that dish', () => {
    all('named', ['chicken biryani for two', 'egg fried rice please', 'I want prawn curry', 'two masala dosas', 'masala dosa x2', 'can I get a masala dosa?', 'mujhe dosa chahiye bhai', 'hungry, want dosa', 'ek plate biryani', 'do plate biryani dena', 'send a biryani to my home', 'biryani mangwani hai', 'dinner for two, nothing too spicy'])
    for (const [message, dish, expected] of [
      ['chicken biryani for two', 'Hyderabadi Chicken Biryani (Large)', true], ['chicken biryani for two', 'Egg Biryani (Regular)', false], ['chicken biriyani for two', 'Hyderabadi Chicken Biryani (Regular)', true],
      ['two masala dosas', 'Mysore Masala Dosa (Regular)', true], ['egg fried rice please', 'Egg Fried Rice (Combo)', true], ['chicken biryani, no egg', 'Hyderabadi Chicken Biryani (Regular)', true],
      ['dinner for two, nothing too spicy', 'Masala Dosa (Regular)', false], ['I want something veg', 'Veg Thali (Regular)', false], ['I want chicken', 'Butter Chicken (Regular)', false],
    ] as const) assert.equal(guards.namesDish(message, dish), expected, `${message} / ${dish}`)
  })

  test('anything else is unclear, so Genie asks', () => {
    all('unclear', ['something nice', 'a dessert under 150', 'jain food, gluten free', 'a vegetarian dinner without dairy under 350', 'chinese food, I am allergic to soy', 'surprise me', 'make it two', 'yes', 'hello', 'masala dosa', "I'm hungry", 'something spicy under 300', 'make it less spicy', 'I might order a dosa later', 'I was going to order a dosa'])
    all('unclear', ['not that one'], { hasShown: true })
  })

  test('changes to what is there keep working', () => {
    all('order', ['make it two', 'Actually, make it two.', 'yes but make it two', 'can you make it less spicy?', 'swap it for a medu vada', 'just one', 'one more please', 'checkout', "that's all", 'confirm', 'less spicy please', 'place the order', 'ek aur'], { hasCart: true })
    all('order', ['make it two', 'the second one', 'I like that one', 'both please'], { hasShown: true })
    all('remove', ['remove the idli', 'please clear my cart', 'can you take out the dosa?', "I don't want the idli", 'idli hata do'], { hasCart: true })
  })

  test('the longest awkward messages are read quickly', () => {
    for (const piece of ['please ', 'can you ', 'i want to ', 'go ahead and ', 'put ', 'take ', 'the one ', 'under ', '1', 'don\'t ', 'order ', 'x ', 'क्या ', '?', ', ']) {
      const text = piece.repeat(Math.ceil(2000 / piece.length)).slice(0, 2000)
      const started = performance.now()
      kind(text, { hasCart: true, hasShown: true })
      guards.namesDish(text, 'Masala Dosa')
      assert.ok(performance.now() - started < 250, `${piece}: ${performance.now() - started} ms`)
    }
  })

  test('a yes counts only as the answer to an offer', () => {
    const after = (content: string, user = 'hi', toolCalls: unknown = null) => ({ history: [{ role: 'user', content: user }, { role: 'assistant', content, toolCalls }] })
    all('order', ['yes', 'Yes, please prepare that order', 'haan', '₹302 is fine', 'ok go ahead', 'y', 'kar do'], after('It is ₹302. Shall I add Masala Dosa from Dosa Darbar 1?'))
    all('unclear', ['yes', 'ok'], after('Would you like to see more places?'))
    all('unclear', ['yes', 'ok'], after('Here are three dosas.'))
    assert.equal(kind('ok, show me more', after('Shall I add it?')), 'browse')
    // An order that needed one more answer stays an order, until something else is said.
    all('order', ['south indian', 'masala dosa'], after('Which cuisine?', 'order something good'))
    all('unclear', ['no', 'no thanks', 'thank you'], after('Which cuisine?', 'order something good'))
    all('unclear', ['south indian'], after('Which cuisine?', 'suggest something good'))
    all('unclear', ['something sweet'], after('Shall I place this order?', 'order a dosa', [{ awaitingYes: { confirmationId: 'x', step: 'confirm' } }]))
  })
})
