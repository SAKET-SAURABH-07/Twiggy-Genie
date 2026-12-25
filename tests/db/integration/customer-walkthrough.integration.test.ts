/** Faults found by using the chat as a customer, replayed through the real server, tools and database. */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { loadDataset } from '../../../src/db/dataset.ts'
import { createHarness } from '../../support/harness.ts'

const n = new Date()
const DINNER = new Date(Date.UTC(n.getUTCFullYear(), n.getUTCMonth(), n.getUTCDate() + 1, 14, 0))
const h = createHarness(() => ({ clock: () => DINNER }))
const data = loadDataset()
const shop = data.restaurants.find((r) => r.name === 'Urban Junction 109')!
const BHEL = data.dishes.find((d) => d.restaurant_id === shop.id && d.name === 'Bhel Puri' && d.price === 138)!

type Call = { name: string; args?: Record<string, unknown> }
const add = (quantity: number): Call => ({ name: 'add_to_cart', args: { dishId: BHEL.id, quantity, restaurantId: shop.id } })
const search: Call = { name: 'search_restaurants', args: { city: 'Bengaluru', dishQuery: 'Bhel Puri', openNow: true } }

async function customer() {
  const token = await h.newUser()
  let conversationId: string | undefined
  return {
    token,
    items: async () => Object.fromEntries((await h.api('/api/cart', token)).json.items.map((i: any) => [i.dishId, i.quantity])),
    orders: async () => (await h.api('/api/orders', token)).json.orders,
    async say(message: string, calls: Call[] = [], text = 'Sure. What would you like?') {
      h.script(({ outputs }) => (outputs.length < calls.length ? { tools: [calls[outputs.length]!] } : { text }))
      const turn = await h.chat(token, message, conversationId)
      conversationId = turn.conversationId
      return turn
    },
  }
}

test('the real chat: "300 rupay", then ₹306 approved with "order place bilkul mat karna"', async () => {
  const u = await customer()
  await u.say('mujhe kuch spicy khana hai 300 rupay ke andar', [search], 'Bhel Puri at Urban Junction 109: ₹138. Kaunsa chahiye?')
  await u.say('Urban Junction 109 ka ₹138 wala Hot Bhel Puri select karo.\nQuantity 2 add karo. Cart mein item price ₹276 aur delivery fee ₹30 dikhao.\nFinal total ₹306 hai, main is amount ko approve karta hoon.\nKoi aur item add mat karna aur order place bilkul mat karna.', [add(2)], 'Kya main isse cart mein add karoon?')
  assert.deepEqual(await u.items(), { [BHEL.id]: 2 }, 'approved in the first message')
  await u.say('Maine pehle hi ₹306 total approve kiya hai. Ab bina dobara poochhe cart mein add karo. Order place mat karna.', [add(2)], 'Add ho gaya.')
  assert.deepEqual(await u.items(), { [BHEL.id]: 2 }, 'approving again does not double it')
  assert.equal((await u.orders()).length, 0)
})

test('the question about going over is answered by a long approval that turns down another dish', async () => {
  const ask = async () => {
    const u = await customer()
    await u.say('mujhe kuch spicy khana hai ₹300 ke andar', [search], 'Bhel Puri at Urban Junction 109: ₹138. Kaunsa chahiye?')
    assert.match((await u.say('₹138 wala Bhel Puri 2 add karo', [add(2)], 'Add kar diya.')).reply, /₹306/)
    assert.deepEqual(await u.items(), {})
    return u
  }
  const yes = await ask()
  await yes.say('₹306 theek hai. Main apni ₹300 budget limit ko is order ke liye override kar raha hoon. Urban Junction 109 ka ₹138 wala Bhel Puri quantity 2 add karo. ₹122 wala alternative mat lena. Order place mat karna.', [], 'Cart abhi empty hai.')
  assert.deepEqual(await yes.items(), { [BHEL.id]: 2 })
  assert.equal((await yes.orders()).length, 0)
  for (const no of ['₹306 theek nahi hai. ₹122 wala alternative mat lena.', '₹306 approve nahi karta', '₹306 theek hai. Bhel Puri quantity 4 add karo.']) {
    const u = await ask()
    await u.say(no, [add(2)], 'Add kar diya.')
    assert.notDeepEqual(await u.items(), { [BHEL.id]: 4 }, no)
    if (!/quantity 4/.test(no)) assert.deepEqual(await u.items(), {}, no)
  }
})

test('what Sarvam really sent: a search for "Hot Bhel Puri", then the right dish in the same message', async () => {
  const u = await customer()
  await u.say('mujhe kuch spicy khana hai 300 rupay ke andar', [search], 'Bhel Puri at Urban Junction 109: ₹138. Kaunsa chahiye?')
  const found = await u.say('Urban Junction 109 ka Hot Bhel Puri dikhao', [{ name: 'get_menu', args: { restaurantId: shop.id, dishQuery: 'Hot Bhel Puri' } }, { name: 'search_restaurants', args: { city: 'Bengaluru', openNow: true, dishQuery: 'Hot Bhel Puri' } }], 'Bhel Puri at Urban Junction 109: ₹138. Kaunsa chahiye?')
  assert.doesNotMatch(found.reply, /koi dish nahi hai/)
  assert.match(found.reply, /₹138/)
  await u.say('₹306 theek hai. Main apni ₹300 budget limit ko is order ke liye override kar raha hoon. Urban Junction 109 ka ₹138 wala Bhel Puri quantity 2 add karo. ₹122 wala alternative mat lena. Order place mat karna.', [add(2), { name: 'view_cart' }, add(2)], 'Add ho gaya.')
  assert.deepEqual(await u.items(), { [BHEL.id]: 2 })
  assert.equal((await u.orders()).length, 0)
})

test('"order kar do" always brings the bill to confirm, whatever the model says, and orders nothing by itself', async () => {
  const u = await customer()
  await h.api('/api/cart/items', u.token, 'POST', { restaurantId: shop.id, dishId: BHEL.id, quantity: 1 })
  const turn = await u.say('order kar do', [], 'Main order place khud nahi kar sakta. Aap bas "yes" bol sakte hain.')
  assert.equal(turn.preview?.totalPaise, 16800)
  assert.match(turn.reply, /₹168/)
  assert.equal((await u.orders()).length, 0)
  assert.equal((await u.say('yes')).order?.status, 'PLACED')
  const held = await customer()
  await h.api('/api/cart/items', held.token, 'POST', { restaurantId: shop.id, dishId: BHEL.id, quantity: 1 })
  assert.equal((await held.say('order mat karo', [], 'Theek hai.')).preview, null)
  assert.equal((await (await customer()).say('order kar do', [], 'Kya order karna hai?')).preview, null, 'nothing to order in an empty cart')
})

test('dish names in Hindi letters are replaced with what the menu says', async () => {
  const u = await customer()
  const turn = await u.say('मुझे भेल पूरी दिखाओ', [search], 'ये मिल सकते हैं:\n- अर्बन जंक्शन 109 — भेल पूरी, ₹99\n\nकौन सा चाहिए?')
  assert.doesNotMatch(turn.reply, /₹99/)
  assert.match(turn.reply, /Bhel Puri/)
})

test('a tool name in the reply is taken out, and the reply is never empty', async () => {
  const u = await customer()
  assert.doesNotMatch((await u.say('hello', [], 'Namaste! I can call search_restaurants for you. What would you like?')).reply, /search_restaurants/)
  assert.ok((await u.say('hello again', [], 'I will use view_cart.')).reply.trim().length > 5)
})

test('"300 rupay ke andar" is a limit: ₹582 is asked about, not added', async () => {
  const u = await customer()
  await u.say('mujhe kuch spicy khana hai 300 rupay ke andar', [search], 'Bhel Puri at Urban Junction 109: ₹138. Kaunsa chahiye?')
  const turn = await u.say('Bhel Puri 4 add karo', [add(4)], 'Add kar diya.')
  assert.deepEqual(await u.items(), {})
  assert.match(turn.reply, /₹582/)
})

test('"order place bilkul mat karna" adds the dish and orders nothing', async () => {
  const u = await customer()
  await u.say('Bhel Puri dikhao', [search], 'Bhel Puri at Urban Junction 109: ₹138. Kaunsa chahiye?')
  await u.say('Urban Junction 109 ka ₹138 wala Bhel Puri 2 add karo. Order place bilkul mat karna.', [add(2), { name: 'preview_order' }], 'Add kar diya.')
  assert.deepEqual(await u.items(), { [BHEL.id]: 2 })
  assert.equal((await u.orders()).length, 0)
})

test('seeing the order again, and claims of ordering or cancelling that are not true', async () => {
  const u = await customer()
  await h.api('/api/cart/items', u.token, 'POST', { restaurantId: shop.id, dishId: BHEL.id, quantity: 1 })
  const again = await u.say('Show me the order again', [{ name: 'preview_order' }, add(3)], 'Here it is. Shall I place this order?')
  assert.ok(again.preview, 'the order is shown')
  assert.deepEqual(await u.items(), { [BHEL.id]: 1 }, 'looking adds nothing')
  const lie = await u.say('Checkout please', [{ name: 'preview_order' }], 'Your order has been placed!')
  assert.doesNotMatch(lie.reply, /has been placed!/)
  assert.match(lie.reply, /nothing has been ordered yet/)
  await u.say('yes')
  const [order] = await u.orders()
  assert.ok(order)
  const cancel: Call = { name: 'cancel_order', args: { orderId: order.id, reason: 'x' } }
  const claim = await u.say('Tell me about my order', [cancel], 'I cancelled it.')
  assert.doesNotMatch(claim.reply, /I cancelled it/)
  assert.match(claim.reply, /no order was cancelled/)
  assert.notEqual((await u.orders())[0].status, 'CANCELLED')
  const done = await u.say('Please cancel that order', [cancel], 'Your order is cancelled.')
  assert.doesNotMatch(done.reply, /no order was cancelled/)
  assert.equal((await u.orders())[0].status, 'CANCELLED')
  assert.doesNotMatch((await u.say('was my order cancelled?', [], 'Yes, your order was cancelled.')).reply, /no order was cancelled/)
})

test('asking where the order is gets its real status, even when the model also reaches for the cart', async () => {
  const u = await customer()
  await h.api('/api/cart/items', u.token, 'POST', { restaurantId: shop.id, dishId: BHEL.id, quantity: 1 })
  await u.say('Show me the order again', [{ name: 'preview_order' }], 'Shall I place this order?')
  await u.say('yes')
  const [order] = await u.orders()
  const track: Call = { name: 'track_order', args: { orderId: order.id } }
  for (const [message, words] of [['mera order kahan hai?', /restaurant ke jawab ka intezaar/], ['Where is my order?', /waiting for the restaurant/], ['मेरा ऑर्डर कहाँ है?', /रेस्टोरेंट के जवाब का इंतज़ार/]] as const) {
    for (const calls of [[{ name: 'list_orders' }, track, add(1)], [{ name: 'list_orders' }, add(1)]]) {
      const { reply } = await u.say(message, calls, 'Maine Bhel Puri cart mein add kar diya hai.')
      assert.match(reply, words)
      assert.match(reply, /Urban Junction 109/)
      assert.doesNotMatch(reply, /add nahi kiya|not added anything|नहीं जोड़ा|Kaunsi dish|Which dish/)
    }
  }
  assert.deepEqual(await u.items(), {}, 'asking adds nothing')
  assert.equal((await u.orders()).length, 1)
})

test('the model is given order times as an Indian clock shows them, the same in the state and in the tools', async () => {
  const u = await customer()
  await h.api('/api/cart/items', u.token, 'POST', { restaurantId: shop.id, dishId: BHEL.id, quantity: 1 })
  await u.say('Show me the order again', [{ name: 'preview_order' }], 'Shall I place this order?')
  await u.say('yes')
  const [order] = await u.orders()
  const clock = new Date(order.estimatedDeliveryAt).toLocaleString('en-IN', { timeZone: 'Asia/Kolkata', day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit', hour12: true })
  let seen = ''
  h.script((context) => {
    seen = JSON.stringify(context)
    const calls = [{ name: 'list_orders' }, { name: 'track_order', args: { orderId: order.id } }]
    return context.outputs.length < calls.length ? { tools: [calls[context.outputs.length]!] } : { text: 'Your order is placed.' }
  })
  await h.chat(u.token, 'Where is my order?')
  assert.equal(seen.split(clock).length - 1 >= 2, true, `${clock} is in both tool results`)
  assert.doesNotMatch(seen, /"?(?:placedAt|estimatedDeliveryAt|createdAt)\\*":\\*"\d{4}-/)
})
