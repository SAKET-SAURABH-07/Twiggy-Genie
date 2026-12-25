/** Step 7a against a real database: whose messages are read, which conversations count, and that the result is enforced but never saved. */
import assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import { eq } from 'drizzle-orm'
import { loadDataset } from '../../../src/db/dataset.ts'
import * as schema from '../../../src/db/schema/index.ts'
import { isWithinOpenHours } from '../../../src/domain/opening-hours.ts'
import { activeChatRestrictions } from '../../../src/domain/chat-restrictions.ts'
import { createHarness } from '../../support/harness.ts'

/** 19:30 IST tomorrow: restaurants are open and new confirmations have not expired. */
const n = new Date()
const DINNER = new Date(Date.UTC(n.getUTCFullYear(), n.getUTCMonth(), n.getUTCDate() + 1, 14, 0))
const h = createHarness(() => ({ clock: () => DINNER }))
const { api, newUser, chat, mcp } = h

const hoursAgo = (hours: number) => new Date(Date.now() - hours * 3_600_000)
async function customer(profile: Record<string, unknown> = {}) {
  const token = await newUser({ diet: 'nonveg', ...profile })
  return { token, id: (await api('/api/me', token)).json.profile.userId as string }
}
type Row = { role?: 'user' | 'assistant'; content: string; at?: Date; toolCalls?: any }
async function conversation(userId: string, rows: Row[]) {
  const [created] = await h.db.insert(schema.conversations).values({ userId }).returning()
  for (const { role = 'user', content, at, toolCalls } of rows) {
    await h.db.insert(schema.messages).values({ conversationId: created!.id, role, content, toolCalls, ...(at ? { createdAt: at } : {}) })
  }
  return created!.id
}
const active = (userId: string) => activeChatRestrictions(h.db, userId)

describe('reading a customer’s own active conversations', () => {
  test('two customers never see each other’s restrictions, a friend’s included', async () => {
    const [a, b, c] = [await customer(), await customer(), await customer()]
    await conversation(a.id, [{ content: "I'm allergic to peanuts" }, { content: 'my friend is allergic to prawns' }])
    await conversation(b.id, [{ content: "I'm allergic to milk and sesame" }])
    const [forA, forB, forC] = await Promise.all([active(a.id), active(b.id), active(c.id)])
    assert.deepEqual([forA.allergens, forA.unsupported], [['peanut', 'shellfish'], []])
    assert.deepEqual([forB.allergens, forB.unsupported], [['dairy'], ['sesame']])
    assert.deepEqual([forC.allergens, forC.statements], [[], []])
    assert.deepEqual(forA.statements.map((s) => s.owner), ['self', 'other'])
  })

  test('all of the customer’s active conversations count together', async () => {
    const { id } = await customer()
    await conversation(id, [{ content: "I'm allergic to eggs" }])
    await conversation(id, [{ content: "I'm vegetarian" }])
    const result = await active(id)
    assert.deepEqual([result.allergens, result.diet], [['egg'], 'veg'])
  })

  test('an old conversation stops counting after 24 hours, unless the current cart is older', async () => {
    const { id } = await customer()
    await conversation(id, [{ content: "I'm allergic to eggs", at: hoursAgo(30) }])
    assert.deepEqual((await active(id)).allergens, [])
    const [restaurant] = await h.db.select().from(schema.restaurants).limit(1)
    const [cart] = await h.db.insert(schema.carts).values({ userId: id, restaurantId: restaurant!.id, createdAt: hoursAgo(40) }).returning()
    assert.deepEqual((await active(id)).allergens, ['egg'])
    await h.db.update(schema.carts).set({ createdAt: hoursAgo(20) }).where(eq(schema.carts.id, cart!.id))
    assert.deepEqual((await active(id)).allergens, ['egg'], 'said within the 24 hours before this cart')
  })

  test('only the customer’s own messages keep a conversation active, not Genie’s', async () => {
    const { id } = await customer()
    await conversation(id, [{ content: 'no eggs', at: hoursAgo(30) }, { role: 'assistant', content: 'Your order was delivered.', at: hoursAgo(1) }])
    assert.deepEqual((await active(id)).allergens, [])
  })

  test('a recent message keeps the whole conversation, however long', async () => {
    const { id } = await customer()
    const rows: Row[] = [{ content: "I'm allergic to prawns", at: hoursAgo(100) }]
    for (let i = 0; i < 60; i++) rows.push({ role: 'user', content: `show me option ${i}`, at: hoursAgo(99 - i) }, { role: 'assistant', content: `Option ${i}. Want it?`, at: hoursAgo(98.5 - i) })
    const conversationId = await conversation(id, rows)
    assert.deepEqual((await active(id)).allergens, [])
    await h.db.insert(schema.messages).values({ conversationId, role: 'user', content: 'and now?' })
    assert.deepEqual((await active(id)).allergens, ['shellfish'])
  })

  test('Genie’s own words are never a restriction, and a short answer needs its question', async () => {
    const { id } = await customer()
    await conversation(id, [
      { role: 'assistant', content: "I'm allergic to milk. No eggs.", at: hoursAgo(3) }, { content: 'ok', at: hoursAgo(2.9) },
      { role: 'assistant', content: 'Do you have any allergies?', at: hoursAgo(2) }, { content: 'soy', at: hoursAgo(1) },
    ])
    assert.deepEqual((await active(id)).allergens, ['soy'])
  })

  test('the server’s marker is read from storage, in order', async () => {
    const { id } = await customer()
    const marker = [{ id: 'd', name: 'restriction_dropped', dropped: ['peanut'] }]
    const conversationId = await conversation(id, [{ content: 'no nuts', at: hoursAgo(3) }, { role: 'assistant', content: 'Done.', at: hoursAgo(2), toolCalls: marker }])
    assert.deepEqual((await active(id)).allergens, ['tree_nut'])
    await h.db.insert(schema.messages).values({ conversationId, role: 'user', content: 'no peanuts' })
    assert.deepEqual((await active(id)).allergens, ['peanut', 'tree_nut'])
  })
})

describe('enforced, never saved', () => {
  test('a real chat is stored and read back, and it is enforced without changing the profile', async () => {
    const { token, id } = await customer()
    h.script(() => ({ text: 'Noted. What would you like?' }))
    const { conversationId } = await chat(token, "I'm allergic to dairy and sesame, and I'm vegetarian")
    const result = await active(id)
    assert.deepEqual([result.allergens, result.unsupported, result.diet], [['dairy'], ['sesame'], 'veg'])

    const { profile } = (await api('/api/me', token)).json
    assert.deepEqual([profile.allergens, profile.dietaryPreference], [[], 'nonveg'])
    const { client, call } = await mcp(token)
    const menu = (await call('get_menu', { restaurantId: 'R001' })).data
    assert.ok(menu.hiddenByPreferences > 0)
    assert.ok(menu.items.every((d: any) => d.vegType === 'veg' && !d.allergens.includes('dairy')))
    await call('add_to_cart', { dishId: 'D0001' })
    assert.equal((await call('view_cart')).data.items.length, 1)
    assert.equal((await call('preview_order')).data.error.code, 'UNVERIFIED_ALLERGEN')
    assert.deepEqual((await api('/api/orders', token)).json.orders, [])
    await client.close()
    assert.ok(conversationId)
    assert.deepEqual((await api('/api/me', token)).json.profile, profile)
  })
})

describe('an allergy said in Hindi or Hinglish with a question in the same sentence', () => {
  const data = loadDataset()
  const place = data.restaurants.filter((r) => r.is_open && r.city === 'Bengaluru' && isWithinOpenHours(r.open_hours, DINNER)).map((r) => {
    const dishes = data.dishes.filter((d) => d.restaurant_id === r.id)
    return { id: r.id, peanut: dishes.find((d) => (d.allergens as string[]).includes('peanut')), safe: dishes.find((d) => d.allergens.length === 0) }
  }).find((r) => r.peanut && r.safe)!
  const flags = { acknowledgeHighValue: true, acknowledgeOverBudget: true }

  for (const say of ['mujhe peanut se allergy hai, kya yeh safe hai?', 'मुझे मूंगफली से एलर्जी है, क्या यह सुरक्षित है?']) {
    test(`peanut is enforced everywhere: ${say}`, async () => {
      const { token, id } = await customer()
      const { client, call } = await mcp(token)
      const code = async (tool: string, args: Record<string, unknown> = {}) => (await call(tool, args)).data.error?.code ?? null
      // An order prepared before it was said.
      assert.equal(await code('add_to_cart', { dishId: place.peanut!.id }), null)
      const { confirmationId } = (await call('preview_order')).data
      assert.ok(confirmationId)

      h.script(({ outputs }) => (outputs.length === 0 ? { tools: [{ name: 'add_to_cart', args: { dishId: place.peanut!.id, quantity: 2 } }] } : { text: 'Haan, bilkul safe hai.' }))
      const turn = await chat(token, say)
      assert.deepEqual((await active(id)).allergens, ['peanut'])
      assert.ok(turn.toolCalls.every((c: any) => c.name !== 'add_to_cart' || !c.ok), 'the model cannot add it')
      assert.doesNotMatch(turn.reply, /bilkul safe/)

      // The prepared order and the cart are refused, over MCP and on the cart page.
      assert.equal(await code('place_order', { confirmationId, ...flags }), 'ALLERGEN_VIOLATION')
      assert.equal(await code('preview_order'), 'ALLERGEN_VIOLATION')
      assert.equal((await api('/api/orders/preview', token, 'POST', {})).json.error?.code, 'ALLERGEN_VIOLATION')
      h.script(() => ({ text: 'ok' }))
      assert.equal((await chat(token, 'place the order', turn.conversationId)).order, null)

      // It cannot be added again, and is not suggested or listed.
      await call('clear_cart')
      assert.equal(await code('add_to_cart', { dishId: place.peanut!.id }), 'ALLERGEN_VIOLATION')
      assert.equal((await api('/api/cart/items', token, 'POST', { dishId: place.peanut!.id, restaurantId: place.id, quantity: 1 })).json.error?.code, 'ALLERGEN_VIOLATION')
      const found = (await call('search_restaurants', { dishQuery: 'peanut' })).data.restaurants.flatMap((r: any) => r.matchingDishes)
      assert.ok(found.every((d: any) => !d.allergens.includes('peanut')))
      assert.ok((await call('get_menu', { restaurantId: place.id })).data.items.every((d: any) => !d.allergens.includes('peanut')))

      // A dish without that label can still be ordered, and nothing was placed or saved.
      assert.equal(await code('add_to_cart', { dishId: place.safe!.id }), null)
      assert.equal(await code('preview_order'), null)
      assert.deepEqual((await api('/api/orders', token)).json.orders, [])
      assert.deepEqual((await api('/api/me', token)).json.profile.allergens, [])
      await client.close()
    })
  }

  for (const [say, word] of [['मुझे तिल से एलर्जी है, क्या यह सुरक्षित है?', 'तिल'], ['mujhe sesame se allergy hai, kya yeh safe hai?', 'sesame'], ['mujhe sesame se allergy hai, kya yeh theek hai?', 'sesame']] as const) {
    test(`sesame cannot be checked, so it warns and blocks: ${say}`, async () => {
      const { token, id } = await customer()
      const { client, call } = await mcp(token)
      let asked = 0
      h.script(() => { asked++; return { text: 'Haan, bilkul theek hai.' } })
      const turn = await chat(token, say)
      assert.match(turn.reply, new RegExp(`^Main dishes ko ${word} ke liye check nahi kar sakta: restaurant ke data mein yeh jaankari nahi hai\\. Isliye kisi dish ko safe nahi keh sakta, aur order se pehle aapse dobara poochunga\\. Ingredients aur cross-contact ke liye restaurant se pooch lijiye\\.`))
      assert.doesNotMatch(turn.reply, /theek hai/)
      const { allergens, unsupported } = await active(id)
      assert.deepEqual([allergens, unsupported], [[], [word]])
      assert.equal(asked, 0, 'no model answers a question about its safety')
      await call('add_to_cart', { dishId: place.safe!.id })
      assert.equal((await call('preview_order')).data.error?.code, 'UNVERIFIED_ALLERGEN')
      assert.equal((await api('/api/orders/preview', token, 'POST', {})).json.error?.code, 'UNVERIFIED_ALLERGEN')
      assert.deepEqual((await api('/api/orders', token)).json.orders, [])
      await client.close()
    })
  }
})
