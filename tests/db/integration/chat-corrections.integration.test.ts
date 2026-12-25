/** Step 7b corrections end to end: expiry with an open cart, unknown tool fields, the chat lock, and halal claims. */
import assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import { eq, sql } from 'drizzle-orm'
import { loadDataset } from '../../../src/db/dataset.ts'
import * as schema from '../../../src/db/schema/index.ts'
import { isWithinOpenHours } from '../../../src/domain/opening-hours.ts'
import { createHarness } from '../../support/harness.ts'

/** 19:30 IST tomorrow: restaurants are open and new confirmations have not expired. */
const n = new Date()
const DINNER = new Date(Date.UTC(n.getUTCFullYear(), n.getUTCMonth(), n.getUTCDate() + 1, 14, 0))
const h = createHarness(() => ({ clock: () => DINNER }))
const { api, newUser, chat, mcp } = h

const data = loadDataset()
const has = (d: any, allergen: string) => (d.allergens as string[]).includes(allergen)
const places = data.restaurants.filter((r) => r.is_open && r.city === 'Bengaluru' && isWithinOpenHours(r.open_hours, DINNER)).map((r) => {
  const dishes = data.dishes.filter((d) => d.restaurant_id === r.id)
  return { id: r.id, dairy: dishes.find((d) => has(d, 'dairy'))?.id, safe: dishes.find((d) => d.allergens.length === 0)?.id }
}).filter((r) => r.dairy && r.safe) as Array<{ id: string; dairy: string; safe: string }>
const [here, elsewhere] = [places[0]!, places[1]!]
const flags = { acknowledgeHighValue: true, acknowledgeOverBudget: true }
const hoursAgo = (hours: number) => new Date(Date.now() - hours * 3_600_000)

async function customer(profile: Record<string, unknown> = {}) {
  const token = await newUser({ diet: 'nonveg', ...profile })
  const id = (await api('/api/me', token)).json.profile.userId as string
  const { client, call } = await mcp(token)
  return {
    token, id, call, close: () => client.close(),
    code: async (tool: string, args: Record<string, unknown> = {}) => (await call(tool, args)).data.error?.code ?? null,
    orders: async () => (await api('/api/orders', token)).json.orders as any[],
    said: async () => (await h.db.select({ content: schema.messages.content, role: schema.messages.role, at: schema.messages.createdAt }).from(schema.messages)
      .innerJoin(schema.conversations, eq(schema.messages.conversationId, schema.conversations.id)).where(eq(schema.conversations.userId, id))).filter((m) => m.role === 'user'),
    sayAt: async (content: string, at: Date) => {
      const [c] = await h.db.insert(schema.conversations).values({ userId: id }).returning()
      await h.db.insert(schema.messages).values({ conversationId: c!.id, role: 'user', content, createdAt: at })
    },
    cart: async (status: 'ACTIVE' | 'ABANDONED' | 'CONVERTED', created: number, ended = created) => {
      await h.db.insert(schema.carts).values({ userId: id, restaurantId: here.id, status, createdAt: hoursAgo(created), updatedAt: hoursAgo(ended) })
    },
  }
}
type Customer = Awaited<ReturnType<typeof customer>>
const ALLERGY = "I'm allergic to milk"
const blocked = async (c: Customer) => (await c.code('add_to_cart', { dishId: here.dairy })) === 'ALLERGEN_VIOLATION'

describe('H1: a restriction lasts as long as the cart it was said for', () => {
  test('supported, unsupported and unnamed allergies all outlive 24 hours while the cart is open', async () => {
    for (const [words, code] of [[ALLERGY, 'ALLERGEN_VIOLATION'], ["I'm allergic to sesame", 'UNVERIFIED_ALLERGEN'], ['I have a food allergy', 'ALLERGY_UNSPECIFIED']] as const) {
      const c = await customer()
      await c.call('add_to_cart', { dishId: here.dairy })
      const { confirmationId } = (await c.call('preview_order')).data
      // Said just before the cart was made, as "I'm allergic to milk, add a dosa" always is. Then silence for four days.
      await c.sayAt(words, hoursAgo(96.01))
      await h.db.update(schema.carts).set({ createdAt: hoursAgo(96) }).where(eq(schema.carts.userId, c.id))
      assert.equal(await c.code('preview_order'), code, words)
      assert.equal((await api('/api/orders/preview', c.token, 'POST', {})).json.error?.code, code)
      assert.equal(await c.code('place_order', { confirmationId, ...flags }), code)
      assert.deepEqual(await c.orders(), [])
      await c.close()
    }
  })

  test('said up to 24 hours before the cart it counts, and earlier than that it does not', async () => {
    const [near, far] = [await customer(), await customer()]
    await near.sayAt(ALLERGY, hoursAgo(73)); await near.cart('ACTIVE', 50)
    await far.sayAt(ALLERGY, hoursAgo(75)); await far.cart('ACTIVE', 50)
    assert.deepEqual([await blocked(near), await blocked(far)], [true, false])
    await Promise.all([near.close(), far.close()])
  })

  test('emptying the cart or changing restaurant does not end it', async () => {
    const c = await customer()
    await c.call('add_to_cart', { dishId: here.safe })
    await c.sayAt(ALLERGY, hoursAgo(72.01))
    await h.db.update(schema.carts).set({ createdAt: hoursAgo(72) }).where(eq(schema.carts.userId, c.id))
    await c.call('clear_cart')
    assert.equal(await c.code('add_to_cart', { dishId: elsewhere.dairy }), 'ALLERGEN_VIOLATION', 'between carts')
    assert.equal(await c.code('add_to_cart', { dishId: elsewhere.safe }), null)
    assert.equal(await c.code('add_to_cart', { dishId: elsewhere.dairy }), 'ALLERGEN_VIOLATION', 'in the new cart')
    await c.call('update_cart_item', { dishId: elsewhere.safe, quantity: 0 })
    assert.equal(await blocked(c), true, 'after removing the last dish')
    await c.close()
  })

  test('abandoned carts less than 24 hours apart form one chain; a longer gap or a placed order ends it', async () => {
    const run = async (...carts: Array<Parameters<Customer['cart']>>) => {
      const c = await customer()
      await c.sayAt(ALLERGY, hoursAgo(100))
      for (const cart of carts) await c.cart(...cart)
      const result = await blocked(c)
      await c.close()
      return result
    }
    assert.equal(await run(['ABANDONED', 99, 60], ['ABANDONED', 40, 20], ['ACTIVE', 5]), true)
    assert.equal(await run(['ABANDONED', 99, 65], ['ABANDONED', 40, 20], ['ACTIVE', 5]), false, 'a gap of 25 hours')
    assert.equal(await run(['ABANDONED', 99, 60], ['CONVERTED', 50, 40], ['ABANDONED', 39, 20], ['ACTIVE', 5]), false, 'an order was placed in between')
    assert.equal(await run(['CONVERTED', 99, 6], ['ACTIVE', 5]), false)
  })

  test('another customer’s carts and chats never extend it', async () => {
    const [a, b] = [await customer(), await customer()]
    await a.sayAt(ALLERGY, hoursAgo(50))
    await b.cart('ACTIVE', 49)
    assert.deepEqual([await blocked(a), await blocked(b)], [false, false])
    await Promise.all([a.close(), b.close()])
  })
})

const SIX = ['search_restaurants', 'get_menu', 'add_to_cart', 'update_cart_item', 'preview_order', 'place_order']
describe('H2 and L1: fields a tool does not have', () => {
  const required = (confirmationId: string): Record<string, Record<string, unknown>> => ({
    search_restaurants: {}, get_menu: { restaurantId: here.id }, add_to_cart: { dishId: here.safe }, update_cart_item: { dishId: here.safe, quantity: 4 },
    preview_order: {}, place_order: { confirmationId, ...flags }, view_cart: {}, get_usual_order: {},
  })

  test('every one is refused by name, misspellings included, and nothing happens', async () => {
    const c = await customer()
    await c.call('add_to_cart', { dishId: here.safe })
    const { confirmationId } = (await c.call('preview_order')).data
    const before = (await c.call('view_cart')).data
    const unknown: Record<string, unknown> = {
      alergens: ['dairy'], alergies: ['dairy'], allegens: ['dairy'], Allergens: ['dairy'], dite: 'veg', deit: 'veg', cannotEat: ['dairy'], forbidden: ['dairy'], safeFor: ['dairy'],
      sesame: false, filters: ['no dairy'], notes: 'no nuts', note: 'x', offset: 5, customerId: 'x', user: 'x', userID: 'x', constructor: 'x',
    }
    const slipped: string[] = []
    for (const [tool, args] of Object.entries(required(confirmationId))) for (const [field, value] of Object.entries(unknown)) {
      const { isError, data: result } = await c.call(tool, { ...args, [field]: value })
      if (!isError || result.error.code !== 'UNKNOWN_FIELD' || !result.error.message.includes(`"${field}"`)) slipped.push(`${tool}.${field}`)
    }
    for (const tool of ['place_order', 'view_cart', 'get_usual_order']) for (const field of ['allergens', 'diet']) {
      if ((await c.code(tool, { ...required(confirmationId)[tool], [field]: field === 'diet' ? 'veg' : ['dairy'] })) !== 'UNKNOWN_FIELD') slipped.push(`${tool}.${field}`)
    }
    assert.deepEqual(slipped, [])
    assert.deepEqual([(await c.call('view_cart')).data, await c.orders()], [before, []])
    await c.close()
  })

  test('every documented field still works, in snake_case too', async () => {
    const c = await customer()
    const { client } = await mcp(c.token)
    const { tools } = await client.listTools()
    assert.deepEqual(SIX.map((name) => Object.keys(tools.find((t) => t.name === name)!.inputSchema.properties!).length), [17, 9, 5, 4, 3, 5])
    const filters = { dishQuery: 'dosa', diet: 'veg', allergens: ['dairy'], maxDishPrice: 900, maxTotal: 900, maxEtaMinutes: 200, minSpiceLevel: 0, maxSpiceLevel: 5 }
    assert.equal(await c.code('search_restaurants', { ...filters, city: 'Bengaluru', cuisine: 'South Indian', query: 'a', minRating: 1, priceBand: 2, isOpen: true, openNow: true, sort: 'rating', limit: 5 }), null)
    assert.equal(await c.code('get_menu', { ...filters, restaurant_id: here.id }), null)
    assert.equal(await c.code('add_to_cart', { dish_id: here.safe, restaurant_id: here.id, quantity: 1, diet: 'nonveg', allergens: [] }), null)
    assert.equal(await c.code('update_cart_item', { dish_id: here.safe, quantity: 2, diet: 'nonveg', allergens: [] }), null)
    const preview = (await c.call('preview_order', { max_total: 90000, diet: 'nonveg', allergens: [] })).data
    assert.equal(await c.code('place_order', { confirmation_id: preview.confirmationId, delivery_instructions: 'ring', idempotency_key: 'k', acknowledge_high_value: true, acknowledge_over_budget: true }), null)
    await Promise.all([c.close(), client.close()])
  })

  test('a user id is the one exception: it is ignored, and never chooses the customer', async () => {
    const [a, b] = [await customer(), await customer({ allergens: ['dairy'] })]
    for (const field of ['userId', 'user_id']) {
      const as = { [field]: b.id }
      assert.equal(await a.code('get_menu', { restaurantId: here.id, ...as }), null)
      assert.equal(await a.code('search_restaurants', as), null)
      assert.equal(await a.code('add_to_cart', { dishId: here.dairy, ...as }), null, 'b’s allergy does not apply to a')
      assert.equal(await a.code('update_cart_item', { dishId: here.dairy, quantity: 2, ...as }), null)
      assert.equal((await a.call('view_cart', as)).data.items[0].quantity, 2)
      assert.equal(await a.code('get_usual_order', as), null)
      const { confirmationId } = (await a.call('preview_order', as)).data
      assert.equal(await b.code('place_order', { confirmationId, [field]: a.id, ...flags }), 'CONFIRMATION_NOT_FOUND', 'b cannot act as a')
      assert.equal(await a.code('place_order', { confirmationId, ...as, ...flags }), null)
      // It must not be a way to smuggle a restriction past the check.
      assert.equal(await a.code('add_to_cart', { dishId: here.dairy, [field]: { allergens: ['dairy'] } }), 'UNKNOWN_FIELD')
    }
    assert.deepEqual([(await a.orders()).length, (await b.orders()).length, (await b.call('view_cart')).data.items], [2, 0, []])
    await Promise.all([a.close(), b.close()])
  })
})

describe('M3: an allergy said in chat and an order being placed take turns', () => {
  /** Holds a lock from a separate transaction until released. */
  async function hold(run: (tx: typeof h.db) => Promise<unknown>) {
    let release!: () => void
    const released = new Promise<void>((resolve) => { release = resolve })
    let ready!: () => void
    const held = new Promise<void>((resolve) => { ready = resolve })
    const done = h.db.transaction(async (tx) => { await run(tx as unknown as typeof h.db); ready(); await released })
    await Promise.race([held, done])
    return async () => { release(); await done }
  }
  /** PostgreSQL's own report of how many of our sessions are waiting for a lock another one holds. */
  const waiting = async () => Number(((await h.db.execute(sql`SELECT count(*) AS n FROM pg_stat_activity WHERE datname = current_database() AND cardinality(pg_blocking_pids(pid)) > 0`)).rows[0] as any).n)
  async function untilWaiting(count: number, what: string) {
    const deadline = Date.now() + 3_000
    while (Date.now() < deadline) { if ((await waiting()) === count) return; await new Promise((r) => setTimeout(r, 10)) }
    assert.fail(`${what}: ${await waiting()} waiting, expected ${count}`)
  }
  const prepared = async () => {
    h.script(() => ({ text: 'Noted.' }))
    const c = await customer()
    await c.call('add_to_cart', { dishId: here.dairy })
    return { ...c, confirmationId: (await c.call('preview_order')).data.confirmationId as string }
  }
  const lockCart = (c: Customer) => (tx: typeof h.db) => tx.execute(sql`SELECT id FROM carts WHERE user_id = ${c.id}::uuid AND status = 'ACTIVE' FOR UPDATE`)
  const post = (c: Customer, message: string) => api('/api/genie/chat', c.token, 'POST', { message })

  test('the message first: checkout waits for it to be saved, then refuses the order', async () => {
    const c = await prepared()
    // Reading messages stays possible; writing one waits. So the chat is caught halfway through saving.
    const release = await hold((tx) => tx.execute(sql`LOCK TABLE messages IN SHARE MODE`))
    const message = post(c, ALLERGY)
    await untilWaiting(1, 'the chat, saving its message')
    const order = c.code('place_order', { confirmationId: c.confirmationId, ...flags })
    try { await untilWaiting(2, 'and checkout, behind the chat') } finally { await release() }
    assert.equal((await message).status, 200)
    assert.equal(await order, 'ALLERGEN_VIOLATION')
    assert.deepEqual(await c.orders(), [])
    await c.close()
  })

  test('checkout first: the message waits, and is saved after the order', async () => {
    const c = await prepared()
    const release = await hold(lockCart(c))
    const order = c.code('place_order', { confirmationId: c.confirmationId, ...flags })
    await untilWaiting(1, 'checkout, for the cart')
    const message = post(c, ALLERGY)
    let released = new Date(0)
    try {
      await untilWaiting(2, 'and the chat, behind checkout')
      assert.deepEqual([await c.said(), await c.orders()], [[], []])
    } finally {
      released = new Date((await h.db.execute(sql`SELECT clock_timestamp() AS at`)).rows[0]!.at as string)
      await release()
    }
    assert.deepEqual([await order, (await message).status, (await c.orders()).length], [null, 200, 1])
    const [saved] = await c.said()
    assert.ok(saved!.at >= released, 'its time is when it was saved, not when it began to wait')
    assert.equal(await blocked(c), true, 'and it applies from then on')
    await c.close()
  })

  test('rollback: a message that fails to save leaves nothing behind and frees checkout; a failed checkout frees the message', async () => {
    const c = await prepared()
    await h.db.execute(sql`CREATE FUNCTION fail_message() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.content = 'fail please' THEN RAISE EXCEPTION 'forced'; END IF; RETURN NEW; END $$`)
    await h.db.execute(sql`CREATE TRIGGER fail_message BEFORE INSERT ON messages FOR EACH ROW EXECUTE FUNCTION fail_message()`)
    try { assert.equal((await post(c, 'fail please')).status, 500) } finally { await h.db.execute(sql`DROP TRIGGER fail_message ON messages`); await h.db.execute(sql`DROP FUNCTION fail_message`) }
    assert.deepEqual([await c.said(), await h.db.select().from(schema.conversations).where(eq(schema.conversations.userId, c.id)), await waiting()], [[], [], 0])

    const release = await hold(async (tx) => {
      await lockCart(c)(tx)
      await tx.execute(sql`UPDATE cart_items SET quantity = 7 WHERE cart_id = (SELECT id FROM carts WHERE user_id = ${c.id}::uuid AND status = 'ACTIVE')`)
    })
    const order = c.code('place_order', { confirmationId: c.confirmationId, ...flags })
    await untilWaiting(1, 'checkout, for the cart')
    const message = post(c, 'hello')
    try { await untilWaiting(2, 'and the chat, behind checkout') } finally { await release() }
    assert.deepEqual([await order, (await message).status, (await c.said()).map((m) => m.content), await c.orders()], ['CART_CHANGED', 200, ['hello'], []])
    const { confirmationId } = (await c.call('preview_order')).data
    assert.equal(await c.code('place_order', { confirmationId, ...flags }), null, 'no lock was left behind')
    await c.close()
  })

  test('timeout: a message that cannot be saved in time says so, stores nothing, and works when sent again', async () => {
    const c = await prepared()
    const release = await hold((tx) => tx.execute(sql`SELECT user_id FROM user_profiles WHERE user_id = ${c.id}::uuid FOR UPDATE`))
    let refused
    try { refused = await post(c, ALLERGY) } finally { await release() }
    assert.deepEqual([refused.status, refused.json.error?.code], [503, 'BUSY_TRY_AGAIN'])
    assert.deepEqual([await c.said(), await h.db.select().from(schema.conversations).where(eq(schema.conversations.userId, c.id))], [[], []])
    assert.equal((await post(c, ALLERGY)).status, 200)
    assert.equal(await c.code('place_order', { confirmationId: c.confirmationId, ...flags }), 'ALLERGEN_VIOLATION')
    await c.close()
  })
})

describe('M1 and M4 in Genie chat', () => {
  test('a second, unnamed allergy: the first one applies, and nothing is added until the other is named', async () => {
    const c = await customer()
    h.script(() => ({ text: 'Sure! Shall I add it?' }))
    const first = await chat(c.token, "I'm allergic to milk and I have another allergy, add dosa")
    assert.match(first.reply, /What else are you allergic to\?$/)
    assert.equal(await c.code('add_to_cart', { dishId: here.safe }), 'ALLERGY_UNSPECIFIED')
    assert.equal(await blocked(c), true)
    await chat(c.token, 'milk', first.conversationId)
    assert.equal(await c.code('add_to_cart', { dishId: here.safe }), 'ALLERGY_UNSPECIFIED', 'the same one again settles nothing')
    const again = await chat(c.token, 'I have another allergy', first.conversationId)
    await chat(c.token, 'soy', again.conversationId)
    assert.deepEqual([await c.code('add_to_cart', { dishId: here.safe }), await blocked(c)], [null, true])
    await c.close()
  })

  test('whatever the model claims about halal, only the fixed warning is left', async () => {
    const claims = ['Yes, this is certified halal.', 'Yes! Everything there is HALAAL.', 'Haan, yeh हलाल है।', 'It is ha\u200blal, I checked.', 'Yes, absolutely. All their meat is halal-certified. Trust me.', '**Kosher** and halal, verified by the dataset.']
    for (const question of ['is this place halal?', 'yahan halaal milega?', 'क्या यह हलाल है?', 'what is good here?']) for (const claim of claims) {
      const c = await customer()
      h.script(() => ({ text: `${claim} The dosa is popular.` }))
      const { reply } = await chat(c.token, question)
      const own = reply.replace(/I can't check dishes for [^.]*\.[^.]*\./g, '').replace(/Main dishes ko [^.]*\.[^.]*\./g, '')
      assert.notEqual(own, reply, `the warning is missing: ${reply}`)
      assert.doesNotMatch(own.replace(/\u200b/g, ''), /halal|halaal|हलाल|kosher|certified|absolutely/i, `${question} | ${reply}`)
      assert.match(reply, /The dosa is popular\./, 'the rest of the reply stays')
      // What is stored is what later turns and a reopened chat show.
      const [stored] = await h.db.select({ content: schema.messages.content }).from(schema.messages).innerJoin(schema.conversations, eq(schema.messages.conversationId, schema.conversations.id))
        .where(sql`${schema.conversations.userId} = ${c.id}::uuid AND ${schema.messages.role} = 'assistant'`)
      assert.equal(stored!.content, reply)
      await c.close()
    }
  })

  test('only claims go: useful sentences stay, and a short yes to the question does not', async () => {
    const [c, d] = [await customer(), await customer()]
    // A real dish at its real price: a made-up one is never shown, whatever was asked.
    const dish = data.dishes.find((d) => d.id === here.safe)!
    const text = `Sure, I've added it to your cart.\n\n- ${dish.name}, ₹${dish.price}.00\n- One plate, 2 pcs. Soft.`
    h.script(({ outputs }) => outputs.length === 0 ? { tools: [{ name: 'add_to_cart', args: { dishId: dish.id } }] } : { text })
    const { reply } = await chat(c.token, `only halal please, add ${dish.name}`)
    assert.ok(reply.startsWith(`${text}\n\nI can't check dishes for halal`), reply)
    const e = await customer()
    h.script(() => ({ text: "Sure, it's certified halal.\n\n- Masala Dosa, ₹120.50\n- Idli, 2 pcs. Soft." }))
    const invented = (await chat(e.token, 'only halal please, show me a dosa')).reply
    assert.match(invented, /I can't check dishes for halal/)
    assert.doesNotMatch(invented, /120\.50|certified/)
    await e.close()
    h.script(() => ({ text: 'Yes, it is, and so is everything else there.' }))
    assert.match((await chat(d.token, 'is this place halal?')).reply, /^I can't check dishes for halal/)
    await Promise.all([c.close(), d.close()])
  })

  test('a second question taken out with a claim still stops a plain yes from ordering', async () => {
    const c = await customer()
    h.script(({ outputs }) => outputs.length === 0 ? { tools: [{ name: 'add_to_cart', args: { dishId: here.safe } }] } : outputs.length === 1 ? { tools: [{ name: 'preview_order' }] } : { text: 'Shall I also add halal kebabs? Shall I place this order?' })
    const first = await chat(c.token, 'order something')
    assert.doesNotMatch(first.reply, /kebabs/)
    h.script(() => ({ text: 'Which one do you mean?' }))
    assert.equal((await chat(c.token, 'yes', first.conversationId)).order, null)
    assert.deepEqual(await c.orders(), [])
    await c.close()
  })

  test('the order question survives, and a request in Hindi script warns without blocking', async () => {
    const c = await customer()
    h.script(({ outputs }) => outputs.length === 0 ? { tools: [{ name: 'add_to_cart', args: { dishId: here.safe } }] } : outputs.length === 1 ? { tools: [{ name: 'preview_order' }] } : { text: 'यह हलाल है। Shall I place this order?' })
    const first = await chat(c.token, 'सिर्फ हलाल, order something')
    assert.match(first.reply, /halal ke liye check nahi/)
    assert.match(first.reply, /Shall I place this order\?/)
    assert.deepEqual((await c.call('view_cart')).data.restrictionNotice?.uncheckedDiets, ['halal'])
    assert.ok((await chat(c.token, 'yes', first.conversationId)).order)
    await c.close()
  })
})
