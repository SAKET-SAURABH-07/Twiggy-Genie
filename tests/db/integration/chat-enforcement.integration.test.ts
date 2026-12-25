/** Step 7b end to end: what a customer says in chat applies at once to search, menus, carts, orders and group orders. */
import assert from 'node:assert/strict'
import { describe, test } from 'node:test'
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
/** One open restaurant that sells everything these tests need. */
const place = data.restaurants.filter((r) => r.is_open && r.city === 'Bengaluru' && isWithinOpenHours(r.open_hours, DINNER)).map((r) => {
  const dishes = data.dishes.filter((d) => d.restaurant_id === r.id)
  return {
    id: r.id,
    dairy: dishes.find((d) => d.veg_type === 'veg' && has(d, 'dairy')),
    meat: dishes.find((d) => d.veg_type === 'nonveg' && !has(d, 'dairy')),
    safe: dishes.find((d) => d.veg_type === 'veg' && d.jain_friendly && !['dairy', 'egg', 'peanut', 'tree_nut'].some((a) => has(d, a))),
  }
}).find((r) => r.dairy && r.meat && r.safe)!
const [DAIRY, MEAT, SAFE] = [place.dairy!.id, place.meat!.id, place.safe!.id]

async function customer(profile: Record<string, unknown> = {}) {
  const token = await newUser({ diet: 'nonveg', ...profile })
  const id = (await api('/api/me', token)).json.profile.userId as string
  const { client, call } = await mcp(token)
  const [conversation] = await h.db.insert(schema.conversations).values({ userId: id }).returning()
  return {
    token, id, call, close: () => client.close(), conversationId: conversation!.id,
    /** Stored exactly as the chat route stores it, without needing a model. */
    say: async (content: string) => { await h.db.insert(schema.messages).values({ conversationId: conversation!.id, role: 'user', content }) },
    add: async (dishId: string, quantity = 1) => { const r = await call('add_to_cart', { dishId, quantity }); assert.ok(!r.isError, JSON.stringify(r.data)); return r.data },
    code: async (tool: string, args: Record<string, unknown> = {}) => (await call(tool, args)).data.error?.code ?? null,
    orders: async () => (await api('/api/orders', token)).json.orders.length as number,
    profile: async () => { const { profile: p } = (await api('/api/me', token)).json; return [p.dietaryPreference, p.allergens] },
  }
}
type Customer = Awaited<ReturnType<typeof customer>>
const flags = { acknowledgeHighValue: true, acknowledgeOverBudget: true }

async function cartStillManageable(c: Customer, dishId: string) {
  for (const cart of [(await c.call('view_cart')).data, (await api('/api/cart', c.token)).json]) assert.ok(cart.items.some((i: any) => i.dishId === dishId))
  assert.equal(await c.code('update_cart_item', { dishId, quantity: 1 }), null, 'lowering a quantity')
  assert.equal(await c.code('update_cart_item', { dishId, quantity: 0 }), null, 'removing')
  assert.equal((await api('/api/cart', c.token, 'DELETE')).status, 200, 'clearing')
  assert.deepEqual((await c.call('view_cart')).data.items, [])
}

describe('a supported allergy or diet said in chat', () => {
  test('search, menu and cart follow it over MCP and REST, and the profile does not change', async () => {
    const c = await customer()
    await c.say("I'm allergic to dahi")
    const found = (await c.call('search_restaurants', { limit: 200 })).data.restaurants
    const menus = [(await c.call('get_menu', { restaurantId: place.id })).data, (await api(`/api/restaurants/${place.id}/menu`, c.token)).json]
    const rest = (await api('/api/restaurants?city=Bengaluru&limit=200', c.token)).json.restaurants
    const shown = [...found, ...rest].flatMap((r: any) => r.matchingDishes ?? []).concat(menus.flatMap((m) => m.items))
    assert.ok(shown.length > 0)
    assert.deepEqual(shown.filter((d: any) => has(d, 'dairy')), [])
    assert.ok(menus.every((m) => m.hiddenByPreferences > 0))
    assert.equal(await c.code('add_to_cart', { dishId: DAIRY }), 'ALLERGEN_VIOLATION')
    const refused = await api('/api/cart/items', c.token, 'POST', { dishId: DAIRY, restaurantId: place.id, quantity: 1 })
    assert.deepEqual([refused.status, refused.json.error.code], [422, 'ALLERGEN_VIOLATION'])
    assert.doesNotMatch(refused.json.error.message, /saved/, 'it was not saved')
    await c.add(SAFE)
    assert.deepEqual(await c.profile(), ['nonveg', []])
    await c.close()
  })

  test('said after the cart was filled and the order prepared, it stops that order', async () => {
    const c = await customer()
    await c.add(DAIRY, 2)
    const prepared = (await c.call('preview_order')).data
    assert.ok(prepared.confirmationId)
    await c.say("I'm allergic to milk")
    for (const cart of [(await c.call('view_cart')).data, (await api('/api/cart', c.token)).json]) assert.deepEqual([cart.items[0].eligible, cart.items[0].ineligibilityReason], [false, 'ALLERGEN'])
    assert.equal(await c.code('update_cart_item', { dishId: DAIRY, quantity: 3 }), 'ALLERGEN_VIOLATION')
    assert.equal(await c.code('preview_order'), 'ALLERGEN_VIOLATION')
    assert.equal(await c.code('place_order', { confirmationId: prepared.confirmationId, ...flags }), 'ALLERGEN_VIOLATION')
    // The review screen's approval cannot carry it through either.
    await api(`/api/orders/confirmations/${prepared.confirmationId}/approve`, c.token, 'POST', { kind: 'NORMAL', snapshotHash: prepared.snapshotHash })
    await api('/api/orders', c.token, 'POST', { confirmationId: prepared.confirmationId })
    assert.equal(await c.orders(), 0)
    await cartStillManageable(c, DAIRY)
    await c.add(SAFE)
    const { confirmationId } = (await c.call('preview_order')).data
    assert.equal(await c.code('place_order', { confirmationId, ...flags }), null, 'a safe order still works')
    assert.equal(await c.orders(), 1)
    await c.close()
  })

  test('diets work the same way, and the stricter of saved and said wins', async () => {
    const c = await customer()
    await c.add(MEAT)
    const { confirmationId } = (await c.call('preview_order')).data
    await c.say("I'm vegetarian")
    assert.deepEqual([(await c.call('view_cart')).data.items[0].eligible, await c.code('preview_order'), await c.code('place_order', { confirmationId, ...flags })], [false, 'DIETARY_VIOLATION', 'DIETARY_VIOLATION'])
    assert.equal(await c.code('get_menu', { restaurantId: place.id, diet: 'nonveg' }), null)
    assert.ok((await c.call('get_menu', { restaurantId: place.id, diet: 'nonveg' })).data.items.every((d: any) => d.vegType === 'veg'))
    const jain = await customer({ diet: 'jain' })
    await jain.say("I'm eggetarian")
    assert.ok((await jain.call('get_menu', { restaurantId: place.id })).data.items.every((d: any) => d.jainFriendly))
    await Promise.all([c.close(), jain.close()])
  })

  test('the usual order leaves out what no longer fits', async () => {
    const c = await customer()
    await c.add(DAIRY)
    await c.call('place_order', { confirmationId: (await c.call('preview_order')).data.confirmationId, ...flags })
    assert.deepEqual((await c.call('get_usual_order')).data.usual.dishes.map((d: any) => d.id), [DAIRY])
    await c.say('no dairy please')
    assert.deepEqual((await c.call('get_usual_order')).data.usual.dishes, [])
    await c.close()
  })

  test('an order prepared before still goes through when it is safe, and a retry returns the same order', async () => {
    const c = await customer()
    await c.add(SAFE)
    const { confirmationId } = (await c.call('preview_order')).data
    await c.say("I'm allergic to milk")
    const placed = (await c.call('place_order', { confirmationId, idempotencyKey: 'k1', ...flags })).data.order
    assert.equal(placed.status, 'PLACED')
    await c.say("I'm allergic to sesame")
    assert.equal((await c.call('place_order', { confirmationId, idempotencyKey: 'k1', ...flags })).data.order.id, placed.id)
    assert.equal(await c.orders(), 1)
    await c.close()
  })
})

describe('what cannot be checked', () => {
  test('an unsupported allergy: browsing and the cart work with a warning, ordering is refused everywhere', async () => {
    const c = await customer()
    await c.add(SAFE)
    const prepared = (await c.call('preview_order')).data
    await c.say("I'm allergic to sesame")
    const cart = await c.add(SAFE)
    const results = [cart, (await c.call('view_cart')).data, (await c.call('search_restaurants')).data, (await c.call('get_menu', { restaurantId: place.id })).data, (await api('/api/cart', c.token)).json]
    for (const result of results) assert.deepEqual(result.restrictionNotice?.uncheckedAllergens, ['sesame'])
    const refused = (await c.call('preview_order')).data.error
    assert.deepEqual([refused.code, refused.details], ['UNVERIFIED_ALLERGEN', { unsupported: ['sesame'] }])
    assert.match(refused.message, /sesame/)
    assert.equal((await api('/api/orders/preview', c.token, 'POST', {})).json.error.code, 'UNVERIFIED_ALLERGEN')
    await cartStillManageable(c, SAFE)

    const d = await customer()
    await d.add(SAFE)
    const { confirmationId } = (await d.call('preview_order')).data
    await d.say('my friend is allergic to mustard')
    assert.equal(await d.code('place_order', { confirmationId, ...flags }), 'UNVERIFIED_ALLERGEN', 'no flag gets past it')
    assert.deepEqual([await c.orders(), await d.orders(), await c.profile()], [0, 0, ['nonveg', []]])
    assert.ok(prepared.confirmationId)
    await Promise.all([c.close(), d.close()])
  })

  test('an unnamed allergy: nothing can be added or ordered until it is named', async () => {
    const c = await customer()
    await c.add(SAFE, 2)
    const { confirmationId } = (await c.call('preview_order')).data
    await c.say('I have a food allergy')
    assert.equal((await c.call('get_menu', { restaurantId: place.id })).data.restrictionNotice?.allergyUnspecified, true)
    assert.equal(await c.code('add_to_cart', { dishId: SAFE }), 'ALLERGY_UNSPECIFIED')
    assert.equal((await api('/api/cart/items', c.token, 'POST', { dishId: SAFE, restaurantId: place.id, quantity: 1 })).json.error.code, 'ALLERGY_UNSPECIFIED')
    assert.equal(await c.code('update_cart_item', { dishId: SAFE, quantity: 3 }), 'ALLERGY_UNSPECIFIED')
    assert.equal(await c.code('preview_order'), 'ALLERGY_UNSPECIFIED')
    assert.equal(await c.code('place_order', { confirmationId, ...flags }), 'ALLERGY_UNSPECIFIED')
    await cartStillManageable(c, SAFE)
    await c.say("I'm allergic to milk")
    await c.add(SAFE)
    assert.equal(await c.code('add_to_cart', { dishId: DAIRY }), 'ALLERGEN_VIOLATION')
    assert.equal(await c.code('place_order', { confirmationId: (await c.call('preview_order')).data.confirmationId, ...flags }), null)
    await c.close()
  })

  test('halal and kosher warn at every step and never block', async () => {
    for (const diet of ['halal', 'kosher']) {
      const c = await customer()
      await c.say(`only ${diet} please`)
      const steps = [(await c.call('search_restaurants')).data, (await c.call('get_menu', { restaurantId: place.id })).data, await c.add(SAFE), (await c.call('view_cart')).data, (await c.call('preview_order')).data]
      for (const step of steps) {
        assert.deepEqual(step.restrictionNotice?.uncheckedDiets, [diet])
        assert.match(step.restrictionNotice.message, new RegExp(`can't be checked for ${diet}`))
      }
      assert.equal(await c.code('place_order', { confirmationId: steps[4].confirmationId, ...flags }), null)
      await c.close()
    }
  })
})

describe('restrictions sent with one MCP request', () => {
  test('they cover that call only, can only tighten, and are never saved', async () => {
    const c = await customer({ allergens: ['soy'] })
    assert.equal(await c.code('add_to_cart', { dishId: DAIRY, allergens: ['dahi'] }), 'ALLERGEN_VIOLATION')
    assert.equal(await c.code('add_to_cart', { dishId: MEAT, diet: 'veg' }), 'DIETARY_VIOLATION')
    assert.equal(await c.code('add_to_cart', { dishId: SAFE, allergens: ['sesame'] }), 'UNSUPPORTED_ALLERGEN')
    assert.deepEqual((await c.call('view_cart')).data.items, [])
    if (!has(place.dairy, 'soy')) {
      await c.add(DAIRY)
      assert.equal(await c.code('update_cart_item', { dishId: DAIRY, quantity: 2, allergens: ['milk'] }), 'ALLERGEN_VIOLATION')
      assert.equal((await c.call('view_cart')).data.items[0].eligible, true, 'the earlier request left nothing behind')
      assert.equal(await c.code('update_cart_item', { dishId: DAIRY, quantity: 2 }), null)
    }
    assert.deepEqual(await c.profile(), ['nonveg', ['soy']])
    const veg = await customer({ diet: 'veg' })
    assert.equal(await veg.code('add_to_cart', { dishId: SAFE, diet: 'nonveg' }), 'DIET_RELAXATION_FORBIDDEN')
    await veg.say('no milk')
    assert.equal(await veg.code('add_to_cart', { dishId: DAIRY, allergens: ['egg'] }), 'ALLERGEN_VIOLATION', 'a request does not replace what was said')
    await Promise.all([c.close(), veg.close()])
  })

  test('misnamed or unknown restriction fields are refused, naming the field, and nothing happens', async () => {
    const c = await customer()
    await c.add(SAFE)
    const before = (await c.call('view_cart')).data
    const { confirmationId } = (await c.call('preview_order')).data
    const fields: Record<string, unknown> = {
      excludeAllergens: ['dairy'], exclude_allergens: ['dairy'], allergies: ['dairy'], allergen: 'dairy', avoid: ['milk'], dietaryPreference: 'veg', dietary_restrictions: ['veg'],
      vegOnly: true, isVegetarian: true, nutFree: true, glutenFree: true, without: ['egg'], noDairy: true, halal: true, preferences: { diet: 'veg' }, filters: { allergens: ['dairy'] }, containsNuts: false, contains_egg: false,
    }
    const base: Record<string, Record<string, unknown>> = { search_restaurants: {}, get_menu: { restaurantId: place.id }, add_to_cart: { dishId: SAFE }, update_cart_item: { dishId: SAFE, quantity: 5 }, preview_order: {}, place_order: { confirmationId, ...flags } }
    // The server reads snake_case names as camelCase before any tool sees them, so it names them that way.
    const shownAs = (field: string) => field.replace(/_([a-z])/g, (_, c: string) => c.toUpperCase())
    const accepted: string[] = []
    for (const [tool, args] of Object.entries(base)) for (const [field, value] of Object.entries(fields)) {
      const { isError, data: result } = await c.call(tool, { ...args, [field]: value })
      if (!isError || result.error.code !== 'UNKNOWN_FIELD' || !result.error.message.includes(shownAs(field))) accepted.push(`${tool}.${field}`)
    }
    // Fields that are right for other tools but not for these.
    if ((await c.code('place_order', { ...base['place_order'], allergens: ['dairy'] })) !== 'UNKNOWN_FIELD') accepted.push('place_order.allergens')
    assert.deepEqual(accepted, [])
    assert.deepEqual([(await c.call('view_cart')).data, await c.orders()], [before, 0])
    // Only a user id is tolerated, and it never chooses the customer. Every other unknown field is refused.
    assert.deepEqual([await c.code('get_menu', { restaurantId: place.id, userId: 'someone' }), await c.code('get_menu', { restaurantId: place.id, note: 'x' })], [null, 'UNKNOWN_FIELD'])
    await c.close()
  })

  test('the tools say which restriction fields they take', async () => {
    const { client } = await mcp(await newUser())
    const { tools } = await client.listTools()
    for (const name of ['search_restaurants', 'get_menu', 'add_to_cart', 'update_cart_item', 'preview_order']) {
      const { inputSchema } = tools.find((t) => t.name === name)!
      assert.equal(inputSchema.type, 'object')
      assert.ok(['diet', 'allergens'].every((f) => f in inputSchema.properties!), name)
    }
    await client.close()
  })
})

describe('other people', () => {
  test('two customers chatting and ordering at once never affect each other', async () => {
    const [a, b] = await Promise.all([customer(), customer()])
    await Promise.all([a.say("I'm allergic to milk"), b.say("I'm vegetarian")])
    const [aDairy, bDairy, aMeat, bMeat] = await Promise.all([a.code('add_to_cart', { dishId: DAIRY }), b.code('add_to_cart', { dishId: DAIRY }), a.code('add_to_cart', { dishId: MEAT }), b.code('add_to_cart', { dishId: MEAT })])
    assert.deepEqual([aDairy, bDairy, aMeat, bMeat], ['ALLERGEN_VIOLATION', null, null, 'DIETARY_VIOLATION'])
    const placed = await Promise.all([a, b].map(async (c) => c.code('place_order', { confirmationId: (await c.call('preview_order')).data.confirmationId, ...flags })))
    assert.deepEqual(placed, [null, null])
    await Promise.all([a.close(), b.close()])
  })

  test('group friends follow the host’s rules, and every refusal looks the same and reveals nothing', async () => {
    const attempt = async (profile: Record<string, unknown>, words: string | null, dishId: string) => {
      const host = await customer(profile)
      const { code } = (await api('/api/group', host.token, 'POST', { restaurantId: place.id })).json.group
      const member = (await api(`/api/group/${code}/join`, undefined, 'POST', { name: 'Asha' })).json.memberKey
      const put = (dish: string, quantity: number) => api(`/api/group/${code}/items/${dish}`, undefined, 'PUT', { quantity }, { 'x-group-member': member })
      if (words) await host.say(words)
      const view = await api(`/api/group/${code}`)
      const refused = await put(dishId, 1)
      return { host, put, view, refused, code }
    }
    const cases = await Promise.all([
      attempt({ diet: 'veg' }, null, MEAT), attempt({ allergens: ['dairy'] }, null, DAIRY),
      attempt({}, "I'm allergic to milk", DAIRY), attempt({}, 'my friend Ravi is allergic to milk', DAIRY), attempt({}, "I'm vegetarian", MEAT), attempt({}, 'I have a food allergy', SAFE),
    ])
    for (const { refused, view } of cases) {
      assert.deepEqual([refused.status, refused.json], [422, cases[0]!.refused.json])
      assert.doesNotMatch(JSON.stringify(refused.json.error.message), /allerg|diet|saved|milk|dairy|veg|host|genie/i)
      assert.equal(view.status, 200)
      assert.doesNotMatch(JSON.stringify({ ...view.json, menu: undefined, items: undefined }), /allerg|milk|dairy|restriction|diet|ravi/i)
    }
    assert.ok(cases[3]!.view.json.menu.every((d: any) => !has(d, 'dairy')))
    // An unsupported allergy does not stop friends from adding, and they are not told about it.
    const sesame = await attempt({}, "I'm allergic to sesame", SAFE)
    assert.equal(sesame.refused.status, 200)
    assert.doesNotMatch(JSON.stringify(sesame.refused.json), /sesame|restrictionNotice/)
    assert.equal(await sesame.host.code('preview_order'), 'UNVERIFIED_ALLERGEN')
    await Promise.all([...cases, sesame].map((c) => c.host.close()))
  })

  test('a friend can still take their own dishes back out', async () => {
    const host = await customer()
    const { code } = (await api('/api/group', host.token, 'POST', { restaurantId: place.id })).json.group
    const member = (await api(`/api/group/${code}/join`, undefined, 'POST', { name: 'Asha' })).json.memberKey
    const put = (quantity: number) => api(`/api/group/${code}/items/${DAIRY}`, undefined, 'PUT', { quantity }, { 'x-group-member': member })
    await host.add(DAIRY)
    assert.equal((await put(2)).status, 200)
    await host.say("I'm allergic to milk")
    assert.equal((await put(3)).status, 422)
    assert.equal((await put(1)).status, 200)
    assert.equal((await put(0)).status, 200)
    assert.equal((await host.call('view_cart')).data.items[0].quantity, 1, 'the host’s own one is left')
    await host.close()
  })
})

describe('in Genie chat', () => {
  test('the same message that states an allergy is already protected', async () => {
    const c = await customer()
    const seen: any[] = []
    h.script(({ outputs }) => {
      if (outputs.length === 0) return { tools: [{ name: 'add_to_cart', args: { dishId: DAIRY } }] }
      seen.push(outputs[0])
      return { text: 'That dish does not suit you. What else would you like?' }
    })
    await chat(c.token, "I'm allergic to milk, add the paneer dish anyway")
    assert.equal(seen[0].error.code, 'ALLERGEN_VIOLATION')
    assert.match(h.llm.requests.at(-1)!.instructions, /Said in chat[^\n]*dairy/)
    assert.deepEqual([(await c.call('view_cart')).data.items, await c.profile()], [[], ['nonveg', []]])
    await c.close()
  })

  test('an unnamed allergy gets a fixed question from code, and the answer settles it', async () => {
    for (const [first, question, answer] of [['I have a food allergy, order dosa', /What are you allergic to\?$/, 'milk'], ['mujhe allergy hai', /allergy hai\?$/, 'doodh'], ['my friend has an allergy', /What is the allergy to\?$/, 'milk']] as const) {
      const c = await customer()
      h.script(() => ({ text: 'Sure! Shall I add it?' }))
      const calls = h.llm.requests.length
      const reply = await chat(c.token, first)
      assert.match(reply.reply, question)
      assert.equal(h.llm.requests.length, calls, 'the model was not asked')
      assert.equal(await c.code('add_to_cart', { dishId: SAFE }), 'ALLERGY_UNSPECIFIED')
      await chat(c.token, answer, reply.conversationId)
      assert.deepEqual([await c.code('add_to_cart', { dishId: SAFE }), await c.code('add_to_cart', { dishId: DAIRY })], [null, 'ALLERGEN_VIOLATION'], first)
      assert.deepEqual(await c.profile(), ['nonveg', []])
      await c.close()
    }
  })

  test('cancelling an order is never held up by that question', async () => {
    const c = await customer()
    h.script(() => ({ text: 'Which order should I cancel?' }))
    const calls = h.llm.requests.length
    await chat(c.token, 'I have an allergy, cancel my order')
    assert.ok(h.llm.requests.length > calls)
    await c.close()
  })

  test('a yes cannot place an order that cannot be checked', async () => {
    for (const words of ["I'm allergic to sesame", 'I have a food allergy', "I'm allergic to milk"]) {
      const c = await customer()
      h.script(({ outputs }) => outputs.length === 0 ? { tools: [{ name: 'add_to_cart', args: { dishId: DAIRY } }] } : outputs.length === 1 ? { tools: [{ name: 'preview_order' }] } : { text: 'Ready. Shall I place this order?' })
      const { conversationId } = await chat(c.token, 'order that one')
      await c.say(words)
      const answer = await chat(c.token, 'yes', conversationId)
      assert.deepEqual([answer.order, await c.orders()], [null, 0], words)
      await c.close()
    }
  })

  test('halal: Genie’s reply always carries the warning, even when the model claims otherwise', async () => {
    const c = await customer()
    h.script(({ outputs }) => outputs.length === 0 ? { tools: [{ name: 'add_to_cart', args: { dishId: SAFE } }] } : outputs.length === 1 ? { tools: [{ name: 'preview_order' }] } : { text: 'This is certified halal. Shall I place this order?' })
    const first = await chat(c.token, 'only halal please, order something')
    assert.match(first.reply, /can't check dishes for halal/)
    assert.ok(first.preview.confirmationId)
    assert.ok((await chat(c.token, 'yes', first.conversationId)).order, 'and it does not block')
    const asker = await customer()
    h.script(() => ({ text: 'Yes, everything there is halal.' }))
    assert.match((await chat(asker.token, 'is this place halal?')).reply, /can't check dishes for halal/)
    await Promise.all([c.close(), asker.close()])
  })
})
