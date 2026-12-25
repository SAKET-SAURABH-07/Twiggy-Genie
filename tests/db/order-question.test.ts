/** N-01: which question a bare yes would be answering. Doubt must always come out as "other". */
import assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import { isClearYes, namesTheOrder, orderPrompt, questionAsked, type PreparedOrder } from '../../src/domain/genie-guards.ts'

const order: PreparedOrder = { totalPaise: 37_300, restaurantName: 'Dosa Darbar 58', items: [{ name: 'Masala Dosa', quantity: 1 }] }
const all = (expected: 'order' | 'none' | 'other', replies: string[], prepared = order) =>
  assert.deepEqual(replies.filter((reply) => questionAsked(reply, prepared) !== expected), [], `these should be "${expected}"`)

describe('the question Genie asked', () => {
  test('asks to place the prepared order', () => {
    all('order', [
      'Shall I place this order?', 'Shall I place it?', 'I have prepared your order. Shall I place it?', '**Shall I place the order?**', 'Should I go ahead and place this order now?',
      'Your total is ₹373, shall I place it?', 'Total: ₹373.00 including delivery. Would you like me to place this order?', 'Do you want me to place the order for ₹373?',
      'Shall I place this order for 1 × Masala Dosa from Dosa Darbar 58?', 'Shall I place your Masala Dosa order?', 'Shall I go ahead with this order?', 'Would you like to confirm this order?',
      'Everything looks good – shall I place it?', 'Shall I place this order? Say "yes" to confirm the order.', 'Place this order?', 'Shall I place this order for Rs. 373?',
      'Aapka order taiyaar hai. Kya main yeh order kar doon?', 'Total ₹373 hai. Order place kar doon?', 'क्या मैं यह ऑर्डर कर दूँ?',
    ])
  })

  test('asks nothing', () => {
    all('none', ['Your Masala Dosa comes to ₹373 including delivery.', 'Prepared. It should take about 35 minutes.', 'I can also add a lassi if you like.', 'यह तैयार है।'])
  })

  test('asks something else, or more than one thing', () => {
    all('other', [
      'Would you like to add a dessert?', 'Would you like to order a dessert?', 'Shall I add a lassi?', 'Shall I order a gulab jamun?', 'Shall I order it?', 'Anything else?',
      'Is this okay?', 'Shall I go ahead?', 'Which address should I use?', 'Shall I place this order? Would you like a lassi?', 'Would you like a lassi? Shall I place this order?',
      'Shall I place this order?Add a lassi?', 'Shall I place this order or add a lassi?', 'Shall I place this order, or change something?', 'Want a dessert too, shall I place it?',
      'Shall I place this order and add a lassi?', 'Shall I place the order with extra cheese?', 'Shall I place an order for gulab jamun?', 'Shall I place this order for ₹300?',
      'Shall I place this order for 3 Masala Dosa?', 'Would you like another Masala Dosa?', 'Say yes to add a lassi.', 'Shall I place this order? Say yes to add a lassi.',
      'Would you like a lassi with that', 'Shall I cancel the order?', 'Shall I replace this order?', 'Gulab jamun bhi order kar doon?', 'Gulab jamun order kar doon?', 'Gulab jamun order place kar doon?',
      'Aur kuch chahiye?', 'क्या आप मिठाई भी लेंगे?', 'क्या मैं यह ऑर्डर कर दूँ या बदल दूँ?', 'Shall I not place this order?', "Shouldn't I place this order?",
    ])
  })

  test('names from the restaurant data cannot fake or break the question', () => {
    all('order', ['Shall I place this order from Shall I add more? (Special)?'], { ...order, restaurantName: 'Shall I add more? (Special)' })
    all('other', ['Would you like Shall I place this order?'], { ...order, items: [{ name: 'Shall I place this order', quantity: 1 }] })
    all('none', ['Ready: What A Biryani? comes to ₹373.'], { ...order, items: [{ name: 'What A Biryani?', quantity: 1 }] })
  })

  test('the server’s own questions are recognised, and its explicit wording works', () => {
    for (const language of ['English', 'Hinglish', 'Hindi'] as const) {
      assert.equal(questionAsked(`Ready. ${orderPrompt('none', language)}`, order), 'order', language)
      assert.match(orderPrompt('other', language), /"place the order"/)
      assert.equal(orderPrompt('order', language), '')
    }
    for (const m of ['place the order', 'Yes, place the ₹2,088 order', 'Yes, place it', 'confirm the order', 'order place kar do']) assert.ok(isClearYes(m) && namesTheOrder(m), m)
    for (const m of ['yes', 'ok', 'go ahead', 'do it', 'order it', 'yes order', 'haan kar do', 'order kar do', 'yes, confirm']) assert.ok(!namesTheOrder(m), m)
  })
})
