/** Step 7c-3: ordering in spite of an allergy the data cannot check, by a separate yes for one prepared order in Genie only; and rules sent with preview_order. */
import assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import { eq, sql } from 'drizzle-orm'
import { loadDataset } from '../../../src/db/dataset.ts'
import * as schema from '../../../src/db/schema/index.ts'
import { isWithinOpenHours } from '../../../src/domain/opening-hours.ts'
import { createHarness } from '../../support/harness.ts'

const n = new Date()
const DINNER = new Date(Date.UTC(n.getUTCFullYear(), n.getUTCMonth(), n.getUTCDate() + 1, 14, 0))
const h = createHarness(() => ({ clock: () => DINNER }))
const { api, newUser, chat, mcp } = h

const data = loadDataset()
const has = (d: any, allergen: string) => (d.allergens as string[]).includes(allergen)
const open = data.restaurants.filter((r) => r.is_open && r.city === 'Bengaluru' && isWithinOpenHours(r.open_hours, DINNER)).map((r) => r.id)
const place = open.map((id) => {
  const dishes = data.dishes.filter((d) => d.restaurant_id === id)
  return { id, safe: dishes.find((d) => d.veg_type === 'veg' && d.allergens.length === 0 && d.price > 110), peanut: dishes.find((d) => has(d, 'peanut')) }
}).find((r) => r.safe && r.peanut)!
/** No open Bengaluru restaurant sells all three, so this one is from another. */
const DAIRY = data.dishes.find((d) => open.includes(d.restaurant_id) && d.veg_type === 'nonveg' && has(d, 'dairy'))!
const JAIN = data.dishes.find((d) => open.includes(d.restaurant_id) && d.jain_friendly && d.veg_type === 'veg')!
const SAFE = place.safe!
const MANY = Math.ceil(2100 / SAFE.price)
const rupees = (amount: number) => `₹${amount.toLocaleString('en-IN')}`
const flags = { acknowledgeHighValue: true, acknowledgeOverBudget: true }
const ASK = (words = 'sesame') => `I can't check this order for ${words}. The restaurant data doesn't cover it, so these dishes may contain it. Do you want to place this order anyway?`

/** The model adds a dish, prepares the order and asks. It never sees the yeses. */
const ordering = (dishId: string, quantity = 1) => h.script(({ outputs }) =>
  outputs.length === 0 ? { tools: [{ name: 'add_to_cart', args: { dishId, quantity } }] }
  : outputs.length === 1 ? { tools: [{ name: 'preview_order', args: {} }] } : { text: 'It is ready. Shall I place this order?' })
const idle = () => h.script(() => ({ text: 'What would you like?' }))

async function customer(allergy = "I'm allergic to sesame") {
  const token = await newUser({ diet: 'nonveg' })
  const id = (await api('/api/me', token)).json.profile.userId as string
  idle()
  const { conversationId } = await chat(token, allergy)
  return {
    token, id, conversationId,
    say: (message: string) => chat(token, message, conversationId),
    orders: async () => (await api('/api/orders', token)).json.orders as any[],
    async prepare(quantity = 1) {
      ordering(SAFE.id, quantity)
      const turn = await chat(token, `order ${quantity} ${SAFE.name}`, conversationId)
      idle()
      assert.ok(turn.preview, turn.reply)
      return turn
    },
  }
}
const history = (orderId: string) => h.db.select().from(schema.orderStatusHistory).where(eq(schema.orderStatusHistory.orderId, orderId))

describe('an allergy the data cannot check needs its own yes', () => {
  test('order yes, then warning yes, then it is placed and recorded', async () => {
    const c = await customer()
    const prepared = await c.prepare()
    assert.match(prepared.reply, /can't check dishes for sesame/)
    assert.match(prepared.reply, /Please contact the restaurant to check the ingredients and cross-contact/)
    assert.match(prepared.reply, /Shall I place this order\?$/)
    assert.doesNotMatch(prepared.reply, /can't place an order/)
    const first = await c.say('yes')
    assert.equal(first.reply, ASK())
    assert.deepEqual([first.order, (await c.orders()).length], [null, 0])
    assert.equal(first.preview.confirmationId, prepared.preview.confirmationId)
    const second = await c.say('yes')
    assert.equal(second.order.status, 'PLACED')
    const [row] = await history(second.order.id)
    assert.deepEqual([row!.changedBy, row!.note], ['customer', 'order placed; customer said yes in chat; acknowledged unchecked allergens: sesame'])
    assert.deepEqual((await api('/api/me', c.token)).json.profile.allergens, [])
  })

  test('above ₹2,000 there are three questions, and each yes answers one', async () => {
    const c = await customer()
    const prepared = await c.prepare(MANY)
    assert.equal(prepared.preview.highValue, true)
    const first = await c.say('yes')
    assert.equal(first.reply, "I can't check this order for sesame. The restaurant data doesn't cover it, so these dishes may contain it. Do you want to continue anyway? I'll ask you to confirm the total next.")
    const second = await c.say('yes')
    assert.match(second.reply, /above ₹2,000\. Are you sure/)
    assert.deepEqual([second.order, (await c.orders()).length], [null, 0])
    const third = await c.say('yes')
    assert.equal(third.order.total, `${SAFE.price * MANY + 30}.00`)
    assert.match((await history(third.order.id))[0]!.note!, /acknowledged unchecked allergens: sesame$/)
  })

  test('in Hinglish and Hindi', async () => {
    const c = await customer('mujhe til se allergy hai')
    await c.prepare()
    const first = await c.say('haan kar do')
    assert.equal(first.reply, 'Main is order ko til ke liye check nahi kar sakta. Restaurant ke data mein yeh jaankari nahi hai, isliye in dishes mein yeh ho sakta hai. Kya phir bhi yeh order kar doon?')
    assert.equal((await c.say('haan')).order.status, 'PLACED')
  })

  test('anything but a clear yes places nothing, and a later yes answers something else', async () => {
    for (const reply of ['no', 'hmm', 'yes but is it really safe?', 'yes 2', 'maybe']) {
      const c = await customer()
      await c.prepare()
      await c.say('yes')
      const turn = await c.say(reply)
      assert.equal(turn.order, null, reply)
      assert.equal((await c.say('yes')).order, null, `yes after ${reply}`)
      assert.equal((await c.orders()).length, 0, reply)
    }
  })

  test('the first yes opens no other checkout: cart page, REST and MCP still refuse, and say where to go', async () => {
    const c = await customer()
    const { preview } = await c.prepare()
    await c.say('yes')
    const { client, call } = await mcp(c.token)
    for (const error of [
      (await api('/api/orders', c.token, 'POST', { confirmationId: preview.confirmationId })).json.error,
      (await call('place_order', { confirmationId: preview.confirmationId, ...flags })).data.error,
      (await call('preview_order')).data.error, (await api('/api/orders/preview', c.token, 'POST', {})).json.error,
    ]) {
      assert.equal(error.code, 'UNVERIFIED_ALLERGEN')
      assert.match(error.message, /sesame/)
      assert.match(error.message, /go back to Genie/)
    }
    for (const field of ['acknowledgedUnchecked', 'acknowledgeUnchecked', 'uncheckedAllergens']) {
      assert.equal((await api('/api/orders', c.token, 'POST', { confirmationId: preview.confirmationId, [field]: ['sesame'] })).status, 400)
      assert.equal((await call('place_order', { confirmationId: preview.confirmationId, [field]: ['sesame'] })).data.error.code, 'UNKNOWN_FIELD')
      assert.equal((await call('preview_order', { [field]: ['sesame'] })).data.error.code, 'UNKNOWN_FIELD')
    }
    assert.equal((await c.orders()).length, 0)
    await client.close()
  })

  test('a changed cart needs a new preview, and every question again', async () => {
    const c = await customer()
    await c.prepare()
    await c.say('yes')
    await api('/api/cart/items', c.token, 'POST', { dishId: SAFE.id, restaurantId: place.id, quantity: 1 })
    const again = await c.say('yes')
    assert.equal(again.order, null)
    assert.match(again.reply, new RegExp(`${rupees(SAFE.price * 2 + 30)}.*Shall I place this order\\?$`, 's'))
    assert.equal((await c.say('yes')).reply, ASK())
    assert.equal((await c.say('yes')).order.total, `${SAFE.price * 2 + 30}.00`)
    assert.equal((await c.orders()).length, 1)
  })

  test('an expired price needs every question again', async () => {
    const c = await customer()
    const { preview } = await c.prepare()
    await c.say('yes')
    await h.db.execute(sql`ALTER TABLE order_confirmations DISABLE TRIGGER USER`)
    await h.db.execute(sql`UPDATE order_confirmations SET created_at = now() - interval '20 minutes', expires_at = now() - interval '10 minutes' WHERE id = ${preview.confirmationId}::uuid`)
    await h.db.execute(sql`ALTER TABLE order_confirmations ENABLE TRIGGER USER`)
    const again = await c.say('yes')
    assert.match(again.reply, /expired.*Shall I place this order\?$/s)
    assert.notEqual(again.preview.confirmationId, preview.confirmationId)
    assert.equal((await c.say('yes')).reply, ASK())
    assert.equal((await c.orders()).length, 0)
  })

  test('another unchecked allergen mentioned meanwhile needs a new warning naming both', async () => {
    const c = await customer()
    await c.prepare()
    await c.say('yes')
    await chat(c.token, "I'm allergic to mustard") // in another chat
    assert.equal((await c.say('yes')).reply, ASK('sesame, mustard'))
    assert.equal((await c.orders()).length, 0)
    const placed = await c.say('yes')
    assert.match((await history(placed.order.id))[0]!.note!, /allergens: sesame, mustard$/)
  })

  test('one mentioned during the last question is caught as well', async () => {
    const c = await customer()
    await c.prepare(MANY)
    await c.say('yes')
    await c.say('yes')
    await chat(c.token, "I'm allergic to mustard")
    const turn = await c.say('yes')
    assert.match(turn.reply, /check this order for sesame, mustard\./)
    assert.equal((await c.orders()).length, 0)
    assert.match((await c.say('yes')).reply, /Are you sure/)
    assert.equal((await c.say('yes')).order.status, 'PLACED')
  })

  test('it never covers an allergen that can be checked, a diet, or an unnamed allergy', async () => {
    const both = await customer("I'm allergic to peanuts and sesame")
    ordering(place.peanut!.id)
    const refused = await both.say(`order a ${place.peanut!.name}`)
    assert.deepEqual([refused.preview, refused.order], [null, null])
    const unnamed = await customer()
    await unnamed.prepare()
    await unnamed.say('yes')
    await chat(unnamed.token, 'I have a food allergy')
    const held = await unnamed.say('yes')
    assert.equal(held.order, null)
    assert.match(held.reply, /allergy/i)
    assert.equal((await unnamed.orders()).length, 0)
    const late = await customer()
    ordering(DAIRY.id)
    assert.ok((await late.say(`order a ${DAIRY.name}`)).preview)
    idle()
    await late.say('yes')
    await chat(late.token, "I'm allergic to milk")
    assert.equal((await late.say('yes')).order, null)
    assert.equal((await late.orders()).length, 0)
  })

  test('it is not remembered for the next order, another chat or another customer', async () => {
    const c = await customer()
    await c.prepare()
    await c.say('yes')
    const elsewhere = await chat(c.token, 'yes')
    assert.equal(elsewhere.order, null)
    const other = await customer()
    assert.equal((await api('/api/genie/chat', other.token, 'POST', { message: 'yes', conversationId: c.conversationId })).status, 404)
    assert.ok((await c.say('yes')).order)
    await c.prepare()
    assert.equal((await c.say('yes')).reply, ASK(), 'asked again')
    await other.prepare()
    assert.equal((await other.say('yes')).reply, ASK())
    assert.deepEqual([(await c.orders()).length, (await other.orders()).length], [1, 0])
  })

  test('two yeses at the same moment make one order', async () => {
    const c = await customer()
    await c.prepare()
    await c.say('yes')
    await Promise.all([c.say('yes'), c.say('yes')])
    assert.equal((await c.orders()).length, 1)
  })

  test('the customer’s limit still applies', async () => {
    const c = await customer()
    ordering(SAFE.id)
    const turn = await c.say(`order a ${SAFE.name} under ₹${SAFE.price}`)
    assert.deepEqual([turn.preview, turn.order], [null, null])
    assert.match(turn.reply, /above your/)
  })

  test('without such an allergy nothing changes: one yes places the order', async () => {
    const token = await newUser({ diet: 'nonveg' })
    ordering(SAFE.id)
    const { conversationId } = await chat(token, `order a ${SAFE.name}`)
    const placed = await chat(token, 'yes', conversationId)
    assert.equal((await history(placed.order.id))[0]!.note, 'order placed; customer said yes in chat')
  })
})

describe('rules sent with preview_order', () => {
  const external = async (profile: Record<string, unknown> = {}) => {
    const token = await newUser({ diet: 'nonveg', ...profile })
    const { client, call } = await mcp(token)
    return { token, call, close: () => client.close(), code: async (tool: string, args: Record<string, unknown> = {}) => (await call(tool, args)).data.error?.code ?? null }
  }
  test('they are applied, kept with the preview and reported, and the profile stays as it was', async () => {
    const c = await external({ allergens: ['egg'] })
    await c.call('add_to_cart', { dishId: SAFE.id })
    const { data: preview } = await c.call('preview_order', { diet: 'veg', allergens: ['peanuts', 'milk'] })
    assert.deepEqual(preview.snapshot.request_restrictions, { diet: 'veg', allergens: ['dairy', 'peanut'] })
    assert.deepEqual(preview.restrictionsApplied, { diet: 'veg', allergens: ['dairy', 'egg', 'peanut'] })
    assert.deepEqual(preview.snapshot.restrictions, { diet: 'nonveg', allergens: ['egg'] }, 'the saved ones are reported as before')
    assert.deepEqual((await api('/api/me', c.token)).json.profile.allergens, ['egg'])
    assert.equal(await c.code('place_order', { confirmationId: preview.confirmationId }), null)
    await c.close()
  })
  test('a dish that breaks one is refused, for the allergen and for the diet', async () => {
    const c = await external()
    await c.call('add_to_cart', { dishId: DAIRY.id })
    assert.equal(await c.code('preview_order', { allergens: ['milk'] }), 'ALLERGEN_VIOLATION')
    assert.equal(await c.code('preview_order', { diet: 'veg' }), 'DIETARY_VIOLATION')
    assert.equal(await c.code('preview_order', { allergens: ['sesame'] }), 'UNSUPPORTED_ALLERGEN')
    assert.equal(await c.code('preview_order', { excludeAllergens: ['milk'] }), 'UNKNOWN_FIELD')
    assert.equal(await c.code('preview_order'), null, 'they cover that call only')
    await c.close()
  })
  test('they can only tighten the saved rules', async () => {
    const c = await external({ diet: 'jain' })
    await c.call('add_to_cart', { dishId: JAIN.id })
    assert.equal(await c.code('preview_order', { diet: 'nonveg' }), 'DIET_RELAXATION_FORBIDDEN')
    assert.equal((await c.call('preview_order')).data.restrictionsApplied.diet, 'jain')
    await c.close()
  })
  test('they are checked again when the order is placed, over MCP and REST', async () => {
    for (const route of ['mcp', 'rest']) {
      const c = await external()
      await c.call('add_to_cart', { dishId: SAFE.id })
      const { data: preview } = await c.call('preview_order', { allergens: ['soy'] })
      await h.db.update(schema.dishes).set({ allergens: ['soy'] }).where(eq(schema.dishes.id, SAFE.id))
      try {
        if (route === 'mcp') assert.equal(await c.code('place_order', { confirmationId: preview.confirmationId, ...flags }), 'ALLERGEN_VIOLATION')
        else {
          await api(`/api/orders/confirmations/${preview.confirmationId}/approve`, c.token, 'POST', { kind: 'NORMAL', snapshotHash: preview.snapshotHash })
          assert.equal((await api('/api/orders', c.token, 'POST', { confirmationId: preview.confirmationId })).json.error.code, 'ALLERGEN_VIOLATION')
        }
      } finally {
        await h.db.update(schema.dishes).set({ allergens: [...SAFE.allergens] }).where(eq(schema.dishes.id, SAFE.id))
      }
      await c.close()
    }
  })
  test('a preview without them is exactly as before', async () => {
    const c = await external()
    await c.call('add_to_cart', { dishId: SAFE.id })
    const { data: preview } = await c.call('preview_order')
    assert.equal('request_restrictions' in preview.snapshot, false)
    const { data: placed } = await c.call('place_order', { confirmationId: preview.confirmationId })
    assert.match((await history(placed.order.id))[0]!.note!, /^\[MCP CLIENT ASSERTION\] normal=asserted/)
    await c.close()
  })
  test('a renewed preview in Genie keeps them', async () => {
    const token = await newUser({ diet: 'nonveg' })
    h.script(({ outputs }) => outputs.length === 0 ? { tools: [{ name: 'add_to_cart', args: { dishId: SAFE.id, quantity: 1 } }] }
      : outputs.length === 1 ? { tools: [{ name: 'preview_order', args: { allergens: ['soy'] } }] } : { text: 'Shall I place this order?' })
    const turn = await chat(token, `order a ${SAFE.name}`)
    await api('/api/cart/items', token, 'POST', { dishId: SAFE.id, restaurantId: place.id, quantity: 1 })
    const again = await chat(token, 'yes', turn.conversationId)
    assert.deepEqual(again.preview.snapshot.request_restrictions.allergens, ['soy'])
  })
})
