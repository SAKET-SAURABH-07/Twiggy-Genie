/**
 * Going over a budget by chat, through the real server, MCP tools and database. The model is scripted. After the
 * customer is asked about an amount, these scripts usually do nothing or the wrong thing, as the live model did:
 * what was asked about must be carried out by the server, not remembered by the model.
 */
import assert from 'node:assert/strict'
import { beforeEach, describe, test } from 'node:test'
import { eq } from 'drizzle-orm'
import { loadDataset } from '../../../src/db/dataset.ts'
import { dishes } from '../../../src/db/schema/index.ts'
import { isWithinOpenHours } from '../../../src/domain/opening-hours.ts'
import { createHarness } from '../../support/harness.ts'

const n = new Date()
const DINNER = new Date(Date.UTC(n.getUTCFullYear(), n.getUTCMonth(), n.getUTCDate() + 1, 14, 0))
let now = DINNER
const h = createHarness(() => ({ clock: () => now }))
beforeEach(() => { now = DINNER })

const data = loadDataset()
/** Urban Junction 109 sells two dishes called "Bhel Puri", at ₹92 and ₹138. Two of the dearer one come to ₹306. */
const shop = data.restaurants.find((r) => r.name === 'Urban Junction 109')!
const menu = data.dishes.filter((d) => d.restaurant_id === shop.id && d.veg_type === 'veg')
const BHEL = menu.find((d) => d.name === 'Bhel Puri' && d.price === 138)!
const CHEAP_BHEL = menu.find((d) => d.name === 'Bhel Puri' && d.price === 92)!
const OTHER = menu.find((d) => !/Puri/.test(d.name))!
assert.ok(BHEL && CHEAP_BHEL && OTHER && shop.city === 'Bengaluru' && isWithinOpenHours(shop.open_hours, DINNER))

type Call = { name: string; args?: Record<string, unknown> }
const add = (quantity = 1, dishId = BHEL.id): Call => ({ name: 'add_to_cart', args: { dishId, quantity } })
const search: Call = { name: 'search_restaurants', args: { city: 'Bengaluru', query: 'Urban Junction 109', openNow: true } }
const readMenu: Call = { name: 'get_menu', args: { restaurantId: shop.id } }

async function customer(profile: Record<string, unknown> = {}) {
  const token = await h.newUser(profile)
  let conversationId: string | undefined
  const cart = async () => (await h.api('/api/cart', token)).json
  return {
    token,
    conversation: () => conversationId,
    cart,
    items: async () => Object.fromEntries((await cart()).items.map((i: any) => [i.dishId, i.quantity])),
    orders: async () => (await h.api('/api/orders', token)).json.orders,
    /** One message. The model makes these calls one after another, whatever they return, and then says this. */
    async say(message: string, calls: Call[] = [], text = 'Sure. What would you like?') {
      h.script(({ outputs }) => (outputs.length < calls.length ? { tools: [calls[outputs.length]!] } : { text }))
      const turn = await h.chat(token, message, conversationId)
      conversationId = turn.conversationId
      return turn
    },
  }
}
/** The reported chat up to the question: spicy food within ₹300, the ₹138 Bhel Puri, quantity two. */
async function asked(profile: Record<string, unknown> = {}) {
  const c = await customer(profile)
  await c.say('I want spicy food within ₹300', [search, readMenu], `Here are some options from ${shop.name}: Bhel Puri ₹92, Bhel Puri ₹138. Which one would you like?`)
  await c.say(`The ₹138 Bhel Puri from ${shop.name}`, [], 'How many plates would you like?')
  const question = await c.say('2 plates chahiye', [add(2)], 'Add ho gaya.')
  assert.match(question.reply, /₹306/, question.reply)
  assert.deepEqual(await c.items(), {}, 'nothing is added before the yes')
  return { ...c, question }
}
const done = async (c: Awaited<ReturnType<typeof customer>>, turn: any, label = '') => {
  assert.deepEqual(await c.items(), { [BHEL.id]: 2 }, `${label} ${turn.reply}`)
  assert.equal((await c.cart()).totalPaise, 30600, label)
  assert.equal((await c.orders()).length, 0, 'approving an amount never places an order')
}

describe('the reported ₹306 conversation', () => {
  test('the question names the dish, the number and the amount, and it is the only question', async () => {
    const c = await asked()
    assert.match(c.question.reply, /2 × Bhel Puri/)
    assert.match(c.question.reply, /₹300 hai, yaani ₹6 zyada|₹6 above your ₹300 limit/)
    assert.equal(c.question.reply.match(/\?/g)?.length, 1, c.question.reply)
    assert.match(c.question.reply, /₹306[^?]*\?$/, 'the question is about ₹306')
  })

  test('"₹306 theek hai" adds exactly what was asked about, whatever the model does', async () => {
    for (const [calls, text] of [
      [[], 'This is above your ₹300 budget. Is ₹306 okay?'],
      [[add(1)], 'Added one Bhel Puri.'],
      [[add(1, CHEAP_BHEL.id)], 'I added the ₹92 one instead.'],
    ] as Array<[Call[], string]>) {
      const c = await asked()
      const turn = await c.say('₹306 theek hai', calls, text)
      await done(c, turn)
      assert.match(turn.reply, /2 × Bhel Puri/)
      assert.match(turn.reply, /₹306/)
    }
  })

  test('the other ways of saying yes to that amount', async () => {
    for (const yes of ['₹306 is fine.', '306 theek hai.', 'Haan, ₹306.', 'Haan, 306.', 'Yes, proceed with ₹306.', 'Theek hai, kar do.', 'Yes, go ahead.', 'haan kar do', 'yes', 'haan', '306 is fine', 'Yes, okay to go over budget', 'add it', '₹306 theek hai. Order place mat karna', 'thik h', 'chalega', 'haan krdo', 'fine']) {
      const c = await asked()
      await done(c, await c.say(yes), yes)
    }
  })

  test('a second "yes" adds nothing more', async () => {
    const c = await asked()
    await done(c, await c.say('yes'))
    for (const again of ['yes', 'haan', '₹306 theek hai']) {
      await done(c, await c.say(again, [add(2)], 'Added again.'), again)
    }
  })

  test('two approvals sent at once add it once', async () => {
    const c = await asked()
    h.script(() => ({ text: 'ok' }))
    await Promise.all([h.chat(c.token, 'haan', c.conversation()), h.chat(c.token, 'haan', c.conversation())])
    assert.deepEqual(await c.items(), { [BHEL.id]: 2 })
  })

  test('saying no changes nothing, keeps the limit, and a later yes does nothing', async () => {
    for (const no of ['No.', 'Nahi.', "Don't add it.", 'Stay within ₹300.', 'Leave it.', 'nahi, 300 ke andar rakho']) {
      const c = await asked()
      const turn = await c.say(no, [add(2)], 'Okay.')
      assert.deepEqual(await c.items(), {}, `${no} ${turn.reply}`)
      await c.say('yes', [add(2)], 'Okay.')
      assert.deepEqual(await c.items(), {}, `yes after ${no}`)
    }
  })

  test('an unclear answer gets one question and keeps the offer', async () => {
    const c = await asked()
    const turn = await c.say('hmm, let me think')
    assert.deepEqual(await c.items(), {})
    assert.equal(turn.reply.match(/\?/g)?.length, 1, turn.reply)
    await done(c, await c.say('haan'))
  })

  test('changing the number while it waits uses the new number', async () => {
    const fits = await asked()
    await fits.say('1 hi kar do')
    assert.deepEqual(await fits.items(), { [BHEL.id]: 1 })
    const dearer = await asked()
    const turn = await dearer.say('make it three')
    assert.deepEqual(await dearer.items(), {})
    assert.match(turn.reply, /3 × Bhel Puri.*₹444/s)
    await dearer.say('yes')
    assert.deepEqual(await dearer.items(), { [BHEL.id]: 3 })
  })

  test('another dish, another budget or another subject drops the offer', async () => {
    const dish = await asked()
    await dish.say(`${OTHER.name} add karo instead`, [add(1, OTHER.id)], 'Added.')
    assert.deepEqual(await dish.items(), { [OTHER.id]: 1 })
    await dish.say('haan', [], 'Okay.')
    assert.deepEqual(await dish.items(), { [OTHER.id]: 1 })
    const lower = await asked()
    await lower.say('my budget is under ₹200', [], 'Noted.')
    await lower.say('haan', [add(2)], 'Added.')
    assert.deepEqual(await lower.items(), {})
    const later = await asked()
    await later.say('what are your opening hours', [], 'We are open till late. Anything else?')
    await later.say('yes', [], 'Okay.')
    assert.deepEqual(await later.items(), {})
  })

  test('a different amount is not this approval', async () => {
    const c = await asked()
    await c.say('₹300 is fine', [], 'Okay.')
    assert.deepEqual(await c.items(), {})
  })

  test('it expires: the customer is asked again, and that yes works', async () => {
    const c = await asked()
    now = new Date(DINNER.getTime() + 11 * 60_000)
    const late = await c.say('yes')
    assert.deepEqual(await c.items(), {}, late.reply)
    assert.match(late.reply, /expired/i)
    await done(c, await c.say('yes'))
  })

  test('a changed price is quoted again, never silently charged', async () => {
    const c = await asked()
    await h.db.update(dishes).set({ price: '148.00' }).where(eq(dishes.id, BHEL.id))
    try {
      const turn = await c.say('₹306 theek hai')
      assert.deepEqual(await c.items(), {}, turn.reply)
      assert.match(turn.reply, /₹326/)
      await c.say('haan')
      assert.deepEqual(await c.items(), { [BHEL.id]: 2 })
      assert.equal((await c.cart()).totalPaise, 32600)
    } finally {
      await h.db.update(dishes).set({ price: '138.00' }).where(eq(dishes.id, BHEL.id))
    }
  })

  test('a closed restaurant is explained, and the offer can be retried', async () => {
    const c = await asked()
    now = new Date(Date.UTC(DINNER.getUTCFullYear(), DINNER.getUTCMonth(), DINNER.getUTCDate(), 21, 30))
    if (isWithinOpenHours(shop.open_hours, now)) return
    const turn = await c.say('yes')
    assert.deepEqual(await c.items(), {}, turn.reply)
    assert.doesNotMatch(turn.reply, /Done, I|\b[A-Z]{3,}_[A-Z_]+/)
    assert.match(turn.reply, /haven't added anything/)
  })

  test('a cart changed elsewhere is totalled again first', async () => {
    const c = await asked()
    assert.equal((await h.api('/api/cart/items', c.token, 'POST', { restaurantId: shop.id, dishId: OTHER.id, quantity: 1 })).status, 200)
    const turn = await c.say('yes')
    assert.deepEqual(await c.items(), { [OTHER.id]: 1 }, turn.reply)
    await c.say('yes')
    assert.deepEqual(await c.items(), { [OTHER.id]: 1, [BHEL.id]: 2 })
  })

  test('another customer cannot use it, and it authorizes nothing else', async () => {
    const c = await asked()
    const thief = await customer()
    h.script(() => ({ text: 'ok' }))
    const stolen = await h.api('/api/genie/chat', thief.token, 'POST', { message: 'yes', conversationId: c.conversation() })
    assert.equal(stolen.status, 404)
    await thief.say('yes')
    assert.deepEqual(await thief.items(), {})
    await done(c, await c.say('yes'))
    await c.say(`${OTHER.name} add karo`, [add(1, OTHER.id)], 'Added.')
    assert.deepEqual(await c.items(), { [BHEL.id]: 2 }, 'the limit is still ₹300 for anything new')
    await c.say('Quantity 3 kar do', [], 'Done.')
    assert.deepEqual(await c.items(), { [BHEL.id]: 2 })
  })

  test('the approved cart can still be ordered, with its own yes', async () => {
    const c = await asked()
    await done(c, await c.say('yes'))
    const prepared = await c.say('place the order', [{ name: 'preview_order' }], 'Shall I place this order?')
    assert.equal(prepared.preview?.totalPaise, 30600, prepared.reply)
    assert.doesNotMatch(prepared.reply, /above (your|the) ₹300/)
    const placed = await c.say('yes')
    assert.equal(placed.order?.totalPaise, 30600, placed.reply)
  })

  test('an order asked for in the same breath is prepared after the yes, not placed', async () => {
    const c = await customer()
    await c.say('Order two Bhel Puri from Urban Junction 109 under ₹300', [add(2), { name: 'preview_order' }], 'Ready.')
    assert.deepEqual(await c.items(), {})
    const turn = await c.say('yes')
    await done(c, turn)
    assert.equal(turn.preview?.totalPaise, 30600, turn.reply)
    assert.match(turn.reply, /Shall I place this order\?$/)
  })

  test('a model that asks about the total itself, without trying to add, is carried too', async () => {
    const c = await customer()
    await c.say('I want spicy food within ₹300', [search, readMenu], `${shop.name} has Bhel Puri ₹92 and Bhel Puri ₹138. Which one?`)
    const question = await c.say('the 138 one, 2 plates', [], '2 Bhel Puri would be ₹306, above your ₹300. Is that okay?')
    assert.match(question.reply, /2 × Bhel Puri.*₹306/s, question.reply)
    await done(c, await c.say('₹306 theek hai', [], 'Which dish and how many?'))
  })

  test('a ₹300 budget saved in the profile only: the model asks, and the yes is still carried', async () => {
    for (const yes of ['₹306 theek hai', 'yes', 'thik h']) {
      const c = await customer({ budget: 300 })
      await c.say('I want spicy food', [search, readMenu], `${shop.name} has Bhel Puri ₹92 and Bhel Puri ₹138. Which one?`)
      const question = await c.say('the 138 one, 2 plates', [], '2 Bhel Puri would be ₹306, above your ₹300 budget. Is that okay?')
      assert.match(question.reply, /2 × Bhel Puri.*₹306[^?]*\?$/s, `${yes}: ${question.reply}`)
      await done(c, await c.say(yes, [], 'Which dish and how many?'), yes)
    }
  })

  test('a bare number as the answer to "how many" is carried the same way', async () => {
    for (const number of ['2', 'do', 'two', '2 kar do', 'sirf do']) {
      const c = await customer()
      await c.say('I want spicy food within ₹300', [search, readMenu], `${shop.name} has Bhel Puri ₹92 and Bhel Puri ₹138. Which one?`)
      await c.say(`The ₹138 Bhel Puri from ${shop.name}`, [], 'How many plates would you like?')
      const question = await c.say(number, [add(2)], 'Added.')
      assert.match(question.reply, /2 × Bhel Puri.*₹306[^?]*\?$/s, `${number}: ${question.reply}`)
      await done(c, await c.say('₹306 theek hai'), number)
    }
  })

  test('a saved budget in the profile stays a guide, not a cap', async () => {
    const c = await customer({ budget: 300 })
    const turn = await c.say('Order two Bhel Puri', [add(2), { name: 'preview_order' }], 'Ready. Shall I place this order?')
    assert.equal(turn.preview?.totalPaise, 30600, turn.reply)
    assert.match(turn.reply, /budget/i)
  })
})
