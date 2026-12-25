/** Step 7d: Genie saves an allergy or ends a restriction only after its own fixed question and a clear yes to exactly that. */
import assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import { eq } from 'drizzle-orm'
import { loadDataset } from '../../../src/db/dataset.ts'
import * as schema from '../../../src/db/schema/index.ts'
import { isWithinOpenHours } from '../../../src/domain/opening-hours.ts'
import { createHarness } from '../../support/harness.ts'

const n = new Date()
const DINNER = new Date(Date.UTC(n.getUTCFullYear(), n.getUTCMonth(), n.getUTCDate() + 1, 14, 0))
const h = createHarness(() => ({ clock: () => DINNER }))
const { api, chat } = h
const data = loadDataset()
const open = data.restaurants.filter((r) => r.is_open && r.city === 'Bengaluru' && isWithinOpenHours(r.open_hours, DINNER)).map((r) => r.id)
const SAFE = data.dishes.find((d) => open.includes(d.restaurant_id) && d.veg_type === 'veg' && d.allergens.length === 0)!
const PEANUT = data.dishes.find((d) => open.includes(d.restaurant_id) && (d.allergens as string[]).includes('peanut'))!

const MODEL = 'MODEL REPLY.'
const idle = () => h.script(() => ({ text: MODEL }))
const ordering = (dishId: string) => h.script(({ outputs }) =>
  outputs.length === 0 ? { tools: [{ name: 'add_to_cart', args: { dishId, quantity: 1 } }] }
  : outputs.length === 1 ? { tools: [{ name: 'preview_order', args: {} }] } : { text: 'Ready. Shall I place this order?' })

async function customer(profile: Record<string, unknown> = {}) {
  const token = await h.newUser({ diet: 'nonveg', ...profile })
  idle()
  let conversationId: string | undefined
  return {
    token,
    async say(message: string) { const turn = await chat(token, message, conversationId); conversationId ??= turn.conversationId; return turn },
    newChat() { conversationId = undefined },
    async profile() { const { profile: p } = (await api('/api/me', token)).json; return [p.dietaryPreference, p.allergens] },
    async orders() { return (await api('/api/orders', token)).json.orders.length as number },
    async add(dish: typeof SAFE) { return (await api('/api/cart/items', token, 'POST', { dishId: dish.id, restaurantId: dish.restaurant_id, quantity: 1 })).json.error?.code ?? null },
  }
}
const SAVE = /save .*profile/i
const DROP = /stop avoiding/i

describe('saving what was said to the profile', () => {
  test('a plain statement is asked about once, applied at once, and saved only by a yes', async () => {
    const c = await customer()
    const asked = await c.say("I'm allergic to peanuts")
    assert.equal(asked.reply, "Got it. I'll avoid peanut from now on in our chat. Do you want me to save this allergy to your profile too? If not, just tell me what you'd like to eat.")
    assert.deepEqual([await c.profile(), await c.add(PEANUT)], [['nonveg', []], 'ALLERGEN_VIOLATION'])
    const saved = await c.say('yes')
    assert.match(saved.reply, /^Saved\. Your profile now says to avoid peanut/)
    assert.deepEqual([await c.profile(), await c.orders()], [['nonveg', ['peanut']], 0])
  })

  test('it joins what was saved before, and a stricter diet can be saved the same way', async () => {
    const c = await customer({ allergens: ['egg'] })
    await c.say("I'm allergic to milk and I'm vegetarian")
    await c.say('yes please')
    assert.deepEqual(await c.profile(), ['veg', ['dairy', 'egg']])
    const jain = await customer({ diet: 'jain' })
    assert.equal((await jain.say("I'm vegetarian")).reply, MODEL, 'the saved diet is stricter already')
    assert.deepEqual(await jain.profile(), ['jain', []])
  })

  test('no, another request or an order yes saves nothing, and the allergy still applies', async () => {
    for (const reply of ['no', 'no thanks', 'show me biryani', 'yes, place the order', 'yes, add peanut chikki', 'yes?']) {
      const c = await customer()
      await c.say("I'm allergic to peanuts")
      const turn = await c.say(reply)
      assert.deepEqual([await c.profile(), await c.add(PEANUT), await c.orders()], [['nonveg', []], 'ALLERGEN_VIOLATION', 0], reply)
      await c.say('yes')
      assert.deepEqual(await c.profile(), ['nonveg', []], `a yes after "${reply}" is too late`)
      if (reply.startsWith('no')) assert.match(turn.reply, /won't save it.*still avoid peanut/)
    }
  })

  test('asked after the order when the first message went on to order; that yes places nothing more', async () => {
    const c = await customer()
    ordering(SAFE.id)
    const prepared = await c.say(`I'm allergic to peanuts, order a ${SAFE.name}`)
    idle()
    assert.doesNotMatch(prepared.reply, SAVE)
    const placed = await c.say('yes')
    assert.ok(placed.order)
    assert.match(placed.reply, /Do you want me to save your peanut allergy to your profile, so I always avoid it\?$/)
    assert.deepEqual(await c.profile(), ['nonveg', []], 'the order yes saved nothing')
    await c.say('haan')
    assert.deepEqual([await c.profile(), await c.orders()], [['nonveg', ['peanut']], 1])
  })

  test('asked once per allergy in a conversation, and on request at any time', async () => {
    const c = await customer()
    await c.say("I'm allergic to peanuts")
    await c.say('no')
    assert.equal((await c.say("I'm allergic to peanuts")).reply, MODEL)
    ordering(SAFE.id)
    await c.say(`order a ${SAFE.name}`)
    idle()
    assert.doesNotMatch((await c.say('yes')).reply, SAVE)
    for (const request of ['save my peanut allergy', 'add peanut allergy to my profile', 'please remember my allergy']) assert.match((await c.say(request)).reply, SAVE, request)
    await c.say('yes, save it')
    assert.deepEqual(await c.profile(), ['nonveg', ['peanut']])
    assert.match((await c.say('save my peanut allergy')).reply, /already saved/)
  })

  test("a friend's allergy, a wish and an unchecked allergy are never offered", async () => {
    for (const message of ['my friend is allergic to peanuts', 'no peanuts please', "I'm allergic to sesame"]) {
      const c = await customer()
      assert.doesNotMatch((await c.say(message)).reply, SAVE, message)
      const asked = await c.say('save this allergy to my profile')
      assert.doesNotMatch(asked.reply, /Do you want me to save/, message)
      await c.say('yes')
      assert.deepEqual(await c.profile(), ['nonveg', []], message)
    }
    const c = await customer()
    const mixed = await c.say("I'm allergic to peanuts and sesame")
    assert.match(mixed.reply, /can't check dishes for sesame/)
    assert.match(mixed.reply, /can't save sesame/)
    await c.say('yes')
    assert.deepEqual(await c.profile(), ['nonveg', ['peanut']])
  })

  test('a diet beside an allergy that cannot be saved reads properly', async () => {
    const c = await customer()
    const { reply } = await c.say("I'm vegetarian and allergic to kiwi")
    assert.match(reply, /I can't save kiwi/)
    assert.match(reply, /Do you want me to save your veg diet to your profile\? If not/)
    await c.say('yes')
    assert.deepEqual(await c.profile(), ['veg', []])
  })

  test('a dish already in the cart that no longer fits is pointed out', async () => {
    const c = await customer()
    await c.add(PEANUT)
    assert.match((await c.say("I'm allergic to peanuts")).reply, new RegExp(`${PEANUT.name.replace(/[()]/g, '\\$&')} in your cart doesn't fit`))
  })

  test('in Hinglish', async () => {
    const c = await customer()
    assert.match((await c.say('mujhe peanut se allergy hai')).reply, /Kya main yeh allergy aapki profile mein save kar doon\?/)
    await c.say('haan')
    assert.deepEqual(await c.profile(), ['nonveg', ['peanut']])
  })
})

describe('ending a restriction said in chat', () => {
  test('it stays until a clear yes to the fixed question', async () => {
    for (const request of ["I'm not allergic to peanuts", 'actually peanuts are fine', 'you can stop avoiding peanuts', 'mujhe peanut se allergy nahi hai', 'I have no allergies']) {
      const c = await customer()
      await c.say("I'm allergic to peanuts")
      const asked = await c.say(request)
      assert.match(asked.reply, /stop avoiding|stop kar doon\?$/, request)
      assert.equal(await c.add(PEANUT), 'ALLERGEN_VIOLATION', request)
      const done = await c.say('yes')
      assert.match(done.reply, /stopped avoiding peanut/, request)
      assert.equal(await c.add(PEANUT), null, request)
    }
  })

  test('no, silence or an order yes keeps it, and a later yes is too late', async () => {
    for (const reply of ['no', 'show me chikki', 'yes, place the order', 'yes and add chikki', 'maybe']) {
      const c = await customer()
      await c.say("I'm allergic to peanuts")
      await c.say("I'm not allergic to peanuts")
      await c.say(reply)
      await c.say('yes')
      assert.equal(await c.add(PEANUT), 'ALLERGEN_VIOLATION', reply)
    }
  })

  test('saying it again brings it back', async () => {
    const c = await customer()
    await c.say("I'm allergic to peanuts")
    await c.say("I'm not allergic to peanuts")
    await c.say('yes')
    await c.say("I'm allergic to peanuts")
    assert.equal(await c.add(PEANUT), 'ALLERGEN_VIOLATION')
  })

  test('a saved allergy or diet cannot be ended in chat', async () => {
    const c = await customer({ allergens: ['peanut'] })
    await c.say("I'm allergic to peanuts")
    const turn = await c.say("I'm not allergic to peanuts")
    assert.match(turn.reply, /peanut is saved in your profile/i)
    assert.doesNotMatch(turn.reply, DROP)
    await c.say('yes')
    assert.deepEqual([await c.add(PEANUT), await c.profile()], ['ALLERGEN_VIOLATION', ['nonveg', ['peanut']]])
  })

  test('a diet and an unchecked allergy can be ended; only the named one goes', async () => {
    const c = await customer()
    await c.say("I'm vegetarian and allergic to sesame")
    assert.match((await c.say("I'm not vegetarian")).reply, /stop following the veg diet/)
    await c.say('yes')
    const unchecked = await c.say('forget the sesame allergy')
    assert.match(unchecked.reply, /stop avoiding sesame/)
    await c.say('yes')
    await c.add(SAFE)
    assert.equal((await api('/api/orders/preview', c.token, 'POST', {})).status < 300, true)
  })

  test('a correction applies the new allergy at once and asks about the old one', async () => {
    const c = await customer()
    await c.say("I'm allergic to peanuts")
    const turn = await c.say('not peanuts, I meant milk')
    assert.match(turn.reply, /stop avoiding peanut/)
    await c.say('no')
    assert.equal(await c.add(PEANUT), 'ALLERGEN_VIOLATION')
    const [conversation] = await h.db.select().from(schema.conversations).where(eq(schema.conversations.id, turn.conversationId))
    assert.ok(conversation)
  })

  test('"No, only milk" settles a second allergy that was never named, after a yes', async () => {
    const c = await customer()
    assert.match((await c.say("I'm allergic to milk and I have another allergy")).reply, /What else are you allergic to\?$/)
    assert.match((await c.say('no, only milk')).reply, /carry on without it\?$/)
    assert.equal(await c.add(SAFE), 'ALLERGY_UNSPECIFIED')
    await c.say('yes')
    assert.equal(await c.add(SAFE), null)
  })

  test('asking whether something is fine ends nothing', async () => {
    const c = await customer()
    await c.say("I'm allergic to peanuts")
    assert.doesNotMatch((await c.say('are peanuts fine for me?')).reply, DROP)
  })

  test("nobody else's chat is touched, and a yes in another chat does nothing", async () => {
    const c = await customer()
    await c.say("I'm allergic to peanuts")
    await c.say("I'm not allergic to peanuts")
    c.newChat()
    await c.say('yes')
    assert.equal(await c.add(PEANUT), 'ALLERGEN_VIOLATION')
  })
})

test('cancel_order needs no reason, and keeps one that is given', async () => {
  const c = await customer()
  const { client, call } = await h.mcp(c.token)
  for (const [args, stored] of [[{}, 'No reason given'], [{ reason: 'Ordered twice' }, 'Ordered twice']] as const) {
    await c.add(SAFE)
    const { order } = (await call('place_order', { confirmationId: (await call('preview_order')).data.confirmationId })).data
    assert.equal((await call('cancel_order', { orderId: order.id, ...args })).data.order.status, 'CANCELLED')
    const rows = await h.db.select().from(schema.orderStatusHistory).where(eq(schema.orderStatusHistory.orderId, order.id))
    assert.ok(rows.some((row) => row.toStatus === 'CANCELLED' && row.note?.includes(stored)), JSON.stringify(rows))
  }
  await client.close()
})

test('clear_cart refuses a field it does not know, and clears nothing', async () => {
  const c = await customer()
  await c.add(SAFE)
  const { client, call } = await h.mcp(c.token)
  assert.equal((await call('clear_cart', { allergens: ['peanut'] })).data.error.code, 'UNKNOWN_FIELD')
  assert.equal((await call('view_cart')).data.items.length, 1)
  assert.equal((await call('clear_cart')).isError, false)
  assert.equal((await call('view_cart')).data.items.length, 0)
  await client.close()
})
