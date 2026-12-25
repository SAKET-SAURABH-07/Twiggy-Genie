/**
 * Changing a cart by chat, through the real server, MCP tools and database. The model is scripted to make the calls
 * the live one made in the reported chat (25 December 2026), so these prove what the server does with them.
 */
import assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import { loadDataset } from '../../../src/db/dataset.ts'
import { isWithinOpenHours } from '../../../src/domain/opening-hours.ts'
import { createHarness } from '../../support/harness.ts'

const n = new Date()
const DINNER = new Date(Date.UTC(n.getUTCFullYear(), n.getUTCMonth(), n.getUTCDate() + 1, 14, 0))
const h = createHarness(() => ({ clock: () => DINNER }))
const data = loadDataset()
const bare = (name: string) => name.replace(/ \(.*\)$/, '')
/** An open restaurant with two plain vegetarian dishes of different names, one of them listing peanut. */
const shop = data.restaurants.filter((r) => r.is_open && r.city === 'Bengaluru' && isWithinOpenHours(r.open_hours, DINNER)).map((r) => {
  const veg = data.dishes.filter((d) => d.restaurant_id === r.id && d.veg_type === 'veg')
  const main = veg.find((d) => d.name === 'Bhel Puri' && d.allergens.length === 1)
  return { ...r, main, other: veg.find((d) => !/Puri/.test(d.name)), twin: veg.find((d) => bare(d.name) === 'Bhel Puri' && d.id !== main?.id) }
}).find((r) => r.main && r.other && r.twin)!
const [MAIN, OTHER, TWIN] = [shop.main!, shop.other!, shop.twin!]
type Call = { name: string; args?: Record<string, unknown> }
const add = (quantity = 1, dishId = MAIN.id): Call => ({ name: 'add_to_cart', args: { dishId, quantity } })
const set = (quantity: number, dishId = MAIN.id): Call => ({ name: 'update_cart_item', args: { dishId, quantity } })
const ORDER_NOT_YET = ' Updated cart aur final total batao. Order place mat karna.'

async function customer(quantity = 1, profile: Record<string, unknown> = {}) {
  const token = await h.newUser(profile)
  if (quantity > 0) await h.api('/api/cart/items', token, 'POST', { restaurantId: shop.id, dishId: MAIN.id, quantity })
  let conversationId: string | undefined
  const cart = async () => Object.fromEntries((await h.api('/api/cart', token)).json.items.map((i: any) => [i.dishId, i.quantity]))
  return {
    token, cart,
    /** One message. The model makes these calls one after another, whatever they return, and then says this. */
    async say(message: string, calls: Call[] = [], text = 'Aapka cart dekh lijiye.') {
      h.script(({ outputs }) => (outputs.length < calls.length ? { tools: [calls[outputs.length]!] } : { text }))
      const turn = await h.chat(token, message, conversationId)
      conversationId = turn.conversationId
      return turn
    },
  }
}
const times = (text: string, pattern: RegExp) => [...text.matchAll(new RegExp(pattern.source, 'gi'))].length

describe('defect 1: a clear instruction changes the quantity', () => {
  test('the reported messages, with the calls the model made then: 1 to 2, once', async () => {
    for (const [message, calls] of [
      ['Haan, quantity 2 kar do. Sirf ek baar add karna.', [add(1), set(2), add(1), { name: 'view_cart' }, add(2), add(1)]],
      [`Haan, quantity 2 kar do. Sirf ek baar add karna.${ORDER_NOT_YET}`, [add(1), set(2), add(1), { name: 'view_cart' }, add(2), add(1)]],
      ['Existing Bhel Puri ki quantity 2 kar do. Koi nayi dish add mat karna.', [set(2)]],
      ['Haan, Bhel Puri ki existing quantity 2 kar do. Koi nayi dish add mat karna. Is instruction ko final confirmation samjho aur updated cart dikhao. Order place mat karna.', [set(2)]],
      ['Set the Bhel Puri quantity to 2. Do not place the order.', [add(2)]],
    ] as const) {
      const c = await customer()
      const turn = await c.say(message, [...calls])
      assert.deepEqual(await c.cart(), { [MAIN.id]: 2 }, message)
      assert.ok(turn.toolCalls.every((call: any) => call.ok), `${message}: ${JSON.stringify(turn.toolCalls.map((call: any) => call.summary))}`)
      assert.equal(turn.preview, null)
    }
  })

  test('2 to 1, with either tool, and "one less"', async () => {
    for (const [message, calls] of [['Bhel Puri ki quantity 1 kar do.', [set(1)]], [`Quantity 1 kar do.${ORDER_NOT_YET}`, [add(1)]], ['Bhel Puri ek kam kar do', [set(1), set(1)]]] as const) {
      const c = await customer(2)
      await c.say(message, [...calls])
      assert.deepEqual(await c.cart(), { [MAIN.id]: 1 }, message)
    }
  })

  test('"one more" adds one however often the model calls, and "then make it 1" ends at 1', async () => {
    const more = await customer()
    await more.say('Ek aur Bhel Puri add karo', [add(1), add(1), add(1)])
    assert.deepEqual(await more.cart(), { [MAIN.id]: 2 })
    const both = await customer()
    const turn = await both.say(`Ek aur Bhel Puri add karo, phir quantity 1 kar do.${ORDER_NOT_YET}`, [add(1), set(1), add(1), add(1)])
    assert.deepEqual(await both.cart(), { [MAIN.id]: 1 })
    assert.ok(turn.toolCalls.every((call: any) => call.name === 'view_cart'), 'nothing changed, so no step says it did')
    // A dish that was not in the cart is not doubled either, and an exact number still works.
    const first = await customer(0)
    await first.say('Bhel Puri add karo. Abhi order place mat karna.', [add(1), add(1)])
    assert.deepEqual(await first.cart(), { [MAIN.id]: 1 })
    const three = await customer(0)
    await three.say('order three Bhel Puri', [add(1), set(3)])
    assert.deepEqual(await three.cart(), { [MAIN.id]: 3 })
  })

  test('a question, then a yes: the quantity offered is set, and an unclear yes changes nothing', async () => {
    const c = await customer()
    await c.say('Bhel Puri thoda aur chahiye tha shayad', [], 'Kya aap Bhel Puri ki quantity 2 karna chahte hain?')
    assert.deepEqual(await c.cart(), { [MAIN.id]: 1 })
    await c.say('Haan', [add(2)])
    assert.deepEqual(await c.cart(), { [MAIN.id]: 2 })
    const unclear = await customer()
    await unclear.say('Bhel Puri thoda aur chahiye tha shayad', [], 'Kya aap Bhel Puri ki quantity 2 karna chahte hain, ya 1 hi rakhni hai?')
    await unclear.say('Haan', [set(2)])
    assert.deepEqual(await unclear.cart(), { [MAIN.id]: 1 })
    await unclear.say('Quantity 2 kar do', [set(2)])
    assert.deepEqual(await unclear.cart(), { [MAIN.id]: 2 })
  })

  test('a model that asks again, blames the system or calls nothing does not stop it', async () => {
    const c = await customer()
    const turn = await c.say('Existing Bhel Puri ki quantity 2 kar do.', [], 'System mein issue hai. Kya aap quantity 2 karna chahte hain?')
    assert.deepEqual(await c.cart(), { [MAIN.id]: 2 })
    assert.match(turn.reply, /2 × Bhel Puri/)
    assert.doesNotMatch(turn.reply, /issue|system/i)
    assert.deepEqual(turn.toolCalls.map((call: any) => [call.name, call.ok]), [['update_cart_item', true]])
    assert.equal(turn.cart.items[0].quantity, 2)
  })

  test('while an order waits for a yes, a change is made once and a new order prepared', async () => {
    const c = await customer(0)
    await c.say('Order one Bhel Puri', [add(1), { name: 'preview_order' }], 'It is ready. Shall I place this order?')
    const turn = await c.say('yes but make it two', [add(1), add(1), { name: 'preview_order' }], 'Two are ready. Shall I place this order?')
    assert.deepEqual(await c.cart(), { [MAIN.id]: 2 })
    assert.equal(turn.order, null)
    assert.equal(turn.preview.totalPaise, MAIN.price * 200 + 3000)
    // The model asks again instead of doing it.
    await c.say('make it three', [], 'Do you want three?')
    assert.deepEqual(await c.cart(), { [MAIN.id]: 3 })
  })

  test('no other dish gets in when they said not to add one, nor the same dish in another size', async () => {
    const c = await customer()
    await c.say('Existing Bhel Puri ki quantity 2 kar do. Koi nayi dish add mat karna.', [{ name: 'search_restaurants', args: { city: 'Bengaluru', dishQuery: 'Bhel Puri' } }, add(1, TWIN.id), add(1, OTHER.id), set(2)])
    assert.deepEqual(await c.cart(), { [MAIN.id]: 2 })
    // Naming the other dish is a request for it.
    await c.say(`${bare(OTHER.name)} add karo, aur kuch add mat karna`, [{ name: 'get_menu', args: { restaurantId: shop.id } }, add(1, OTHER.id), add(1, TWIN.id)])
    assert.deepEqual(await c.cart(), { [MAIN.id]: 2, [OTHER.id]: 1 })
  })
})

describe('the guards stay as strict as before', () => {
  test('saying not to order yet prepares nothing and asks nothing', async () => {
    const c = await customer()
    const turn = await c.say('Quantity 2 kar do. Order place mat karna.', [set(2), { name: 'preview_order' }], 'Quantity 2 ho gayi. Kya main yeh order place kar doon?')
    assert.deepEqual(await c.cart(), { [MAIN.id]: 2 })
    assert.equal(turn.preview, null)
    assert.doesNotMatch(turn.reply, /place/i)
    await c.say('haan', [], 'Aur kuch?')
    assert.deepEqual((await h.api('/api/orders', c.token)).json.orders, [], 'and a later yes places nothing')
  })

  test('messages that ask for no change still change nothing', async () => {
    for (const message of ['Bhel Puri add mat karna', "Don't add it", 'quantity 2 mat karo', 'kya quantity 2 ho sakti hai?', 'Bhel Puri kaisi hai? Order place mat karna']) {
      const c = await customer()
      await c.say(message, [set(2), add(1), { name: 'clear_cart' }])
      assert.deepEqual(await c.cart(), { [MAIN.id]: 1 }, message)
    }
  })

  test('a limit still holds for a quantity, and naming the higher total lifts it', async () => {
    const c = await customer(0)
    const [one, two] = [MAIN.price + 30, MAIN.price * 2 + 30]
    await c.say(`Bhel Puri add karo, under ₹${two - 6}. Order place mat karna.`, [add(1)])
    const turn = await c.say('Quantity 2 kar do. Order place mat karna.', [set(2)])
    assert.deepEqual(await c.cart(), { [MAIN.id]: 1 })
    assert.match(turn.reply, new RegExp(`₹${two}.*₹6`, 's'))
    assert.match(turn.reply, new RegExp(`1 × Bhel Puri.*₹${one}`, 's'))
    assert.doesNotMatch(turn.reply, /taiyaar karoon/, 'they said not to order yet')
    // A plain yes straight after that question agrees to it (25 December hardening). Anything short of a yes does not.
    await c.say('theek hai, dekhte hain', [set(2)])
    assert.deepEqual(await c.cart(), { [MAIN.id]: 1 }, 'not a yes')
    const agreed = await c.say(`₹${two} theek hai. Order place mat karna`, [])
    assert.deepEqual(await c.cart(), { [MAIN.id]: 2 })
    assert.equal(agreed.preview, null)
  })

  test('an allergen refuses more of the dish, and Genie cannot call it done', async () => {
    const c = await customer()
    await c.say(`I am allergic to ${MAIN.allergens[0]}`, [], 'Noted.')
    for (const calls of [[], [set(2)]]) {
      const turn = await c.say('Quantity 2 kar do', calls, 'Ho gaya! Quantity 2 hai.')
      assert.deepEqual(await c.cart(), { [MAIN.id]: 1 })
      assert.doesNotMatch(turn.reply, /Ho gaya|Quantity 2 hai/)
      assert.match(turn.reply, /1 × Bhel Puri/)
    }
  })
})

describe('defects 2 and 4: warnings', () => {
  const CHECK = /check nahi kar sakta|can't check dishes for/
  const TRACES = /traces/
  const copied = (word: string) => `Main dishes ko ${word} ke liye check nahi kar sakta: restaurant ke data mein yeh jaankari nahi hai. Isliye kisi dish ko safe nahi keh sakta, aur order se pehle aapse dobara poochunga. Ingredients aur cross-contact ke liye restaurant se pooch lijiye.`

  test('"my saved allergies" is not a new allergy, so nothing is warned about', async () => {
    const c = await customer(1, { allergens: ['dairy'] })
    const first = await c.say('Understand my vegetarian preferences and saved allergies, recommend the best spicy meal', [{ name: 'search_restaurants', args: { city: 'Bengaluru', openNow: true } }], 'Which dish would you like?')
    assert.doesNotMatch(first.reply, CHECK)
    const turn = await c.say(`Quantity 2 kar do.${ORDER_NOT_YET}`, [set(2)], `Quantity 2 ho gayi.\n\n${copied('preferences, saved')}`)
    assert.equal(turn.reply, 'Quantity 2 ho gayi.')
  })

  test('a real one is warned about once when a dish is added, not on every cart change, and again for a new dish', async () => {
    const c = await customer(0)
    await c.say('Mujhe kiwi se allergy hai', [], 'Theek hai.')
    const added = await c.say('Bhel Puri add karo. Order place mat karna.', [add(1)], `Bhel Puri add ho gayi.\n\n${copied('kiwi')}`)
    assert.equal(times(added.reply, CHECK), 1, added.reply)
    for (const [message, calls, text] of [
      ['Quantity 2 kar do. Order place mat karna.', [set(2)], `Quantity 2 ho gayi.\n\n${copied('kiwi')}`],
      ['Bhel Puri ek kam kar do', [set(1)], 'Quantity 1 ho gayi.'],
      ['Mera cart dikhao', [{ name: 'view_cart' }], 'Cart mein 1 Bhel Puri hai.'],
    ] as const) {
      const turn = await c.say(message, [...calls], text)
      assert.doesNotMatch(turn.reply, CHECK, message)
      assert.doesNotMatch(turn.reply, TRACES, message)
      assert.ok(turn.reply.length > 0)
    }
    const other = await c.say(`${bare(OTHER.name)} add karo. Order place mat karna.`, [add(1, OTHER.id)], 'Add ho gaya.')
    assert.equal(times(other.reply, CHECK), 1, other.reply)
  })

  test('it stays with every order, which still needs its own separate yes', async () => {
    const c = await customer(0)
    await c.say("I'm allergic to kiwi", [], 'Noted.')
    const prepared = await c.say('Order one Bhel Puri', [add(1), { name: 'preview_order' }], 'It is ready. Shall I place this order?')
    assert.ok(prepared.preview)
    assert.equal(times(prepared.reply, CHECK), 1, prepared.reply)
    const yes = await c.say('yes')
    assert.match(yes.reply, /can't check this order for kiwi/)
    assert.equal(yes.order, null)
    assert.equal((await h.api('/api/orders', c.token)).json.orders.length, 0)
  })

  test('a promise about food is still taken out of a cart reply, without an unrelated sentence in its place', async () => {
    const c = await customer(1, { allergens: ['dairy'] })
    const turn = await c.say('Quantity 2 kar do', [set(2)], 'Quantity 2 ho gayi, total sahi hai. Yeh dish aapke liye bilkul safe hai. Isme dairy nahi hai.')
    assert.match(turn.reply, /Quantity 2 ho gayi/)
    assert.doesNotMatch(turn.reply, /safe hai|dairy nahi/)
    assert.doesNotMatch(turn.reply, TRACES)
    // Asked about, the traces sentence is still there.
    const asked = await c.say('Is Bhel Puri safe? Does it contain dairy?', [{ name: 'get_menu', args: { restaurantId: shop.id } }], 'Yes, it is dairy-free.')
    assert.match(asked.reply, TRACES)
    assert.doesNotMatch(asked.reply, /dairy-free/)
  })
})
