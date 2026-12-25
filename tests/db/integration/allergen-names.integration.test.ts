/** M-05 through real REST, MCP and orders: an everyday word protects exactly as the dataset's name does. */
import assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import { eq } from 'drizzle-orm'
import { loadDataset } from '../../../src/db/dataset.ts'
import * as schema from '../../../src/db/schema/index.ts'
import { createHarness } from '../../support/harness.ts'

/** 19:30 IST tomorrow: restaurants are open and new confirmations have not expired. */
const n = new Date()
const DINNER = new Date(Date.UTC(n.getUTCFullYear(), n.getUTCMonth(), n.getUTCDate() + 1, 14, 0))
const h = createHarness(() => ({ clock: () => DINNER }))
const { api, newUser, mcp } = h

const dataset = loadDataset()
const cityOf = new Map(dataset.restaurants.filter((r) => r.is_open).map((r) => [r.id, r.city as string]))
/** A dish an open restaurant in this city really sells with that allergen. */
const dishWith = (allergen: string, city = 'Bengaluru') =>
  dataset.dishes.find((d) => cityOf.get(d.restaurant_id) === city && (d.allergens as string[]).includes(allergen))!
/** Not every city sells every allergen (no open Bengaluru restaurant has shellfish). */
const cityWith = (names: readonly string[]) => [...new Set(cityOf.values())].find((city) => names.every((name) => dishWith(name, city)))!
const saved = async (token: string) => (await api('/api/me', token)).json.profile.allergens
const orders = async (token: string) => (await api('/api/orders', token)).json.orders.length

describe('saving an allergy', () => {
  test('signup, profile update and eval token all save the dataset’s names', async () => {
    const person = { name: 'A', deliveryAddress: 'B', city: 'Bengaluru', dietaryPreference: 'nonveg' }
    const signup = await api('/api/signup', undefined, 'POST', { email: 'words@example.com', password: 'correct-horse', ...person, allergens: ['Milk', 'nuts'] })
    assert.equal(signup.status, 201, JSON.stringify(signup.json))
    const login = await api('/api/login', undefined, 'POST', { email: 'words@example.com', password: 'correct-horse' })
    assert.deepEqual(await saved(login.json.token), ['dairy', 'peanut', 'tree_nut'])

    const token = await newUser({ allergens: ['prawns', 'eggs'] })
    assert.deepEqual(await saved(token), ['shellfish', 'egg'])
    assert.equal((await api('/api/me', token, 'PATCH', { allergens: ['wheat', 'soya', 'lactose'] })).status, 200)
    assert.deepEqual(await saved(token), ['gluten', 'soy', 'dairy'])
  })

  test('an unsupported word saves nothing, not even the words around it', async () => {
    const token = await newUser({ allergens: ['soy'] })
    for (const word of ['sesame', 'bread', 'fish', 'seafood', 'no peanuts']) {
      const refused = await api('/api/me', token, 'PATCH', { allergens: ['peanuts', word] })
      assert.deepEqual([refused.status, refused.json.error.code], [422, 'UNSUPPORTED_ALLERGEN'], word)
      assert.ok(refused.json.error.message.includes(`"${word}"`), refused.json.error.message)
    }
    assert.deepEqual(await saved(token), ['soy'])
    assert.equal((await api('/api/eval/token', undefined, 'POST', { diet: 'veg', allergens: ['bread'], city: 'Pune' })).status, 422)
  })
})

describe('a saved everyday word is enforced everywhere', () => {
  for (const [word, names] of [['prawns', ['shellfish']], ['milk', ['dairy']], ['nuts', ['peanut', 'tree_nut']], ['wheat', ['gluten']]] as const) {
    test(`"${word}": search, menu and cart never allow a matching dish`, async () => {
      const city = cityWith(names)
      const token = await newUser({ diet: 'nonveg', allergens: [word], city })
      const { client, call } = await mcp(token)
      const unsafe = (list: any[]) => list.filter((d) => d.allergens.some((a: string) => (names as readonly string[]).includes(a)))
      const found = (await call('search_restaurants', { limit: 200 })).data.restaurants
      assert.ok(found.length > 0)
      assert.deepEqual(unsafe(found.flatMap((r: any) => r.matchingDishes ?? [])), [])
      for (const name of names) {
        const dish = dishWith(name, city)
        const menu = (await call('get_menu', { restaurantId: dish.restaurant_id })).data
        assert.ok(menu.hiddenByPreferences > 0)
        assert.deepEqual(unsafe(menu.items), [])
        assert.equal((await call('add_to_cart', { dishId: dish.id })).data.error.code, 'ALLERGEN_VIOLATION')
        assert.equal((await api('/api/cart/items', token, 'POST', { dishId: dish.id, restaurantId: dish.restaurant_id, quantity: 1 })).json.error.code, 'ALLERGEN_VIOLATION')
      }
      assert.deepEqual((await api('/api/cart', token)).json.items, [])
      await client.close()
    })
  }

  test('a cart prepared before the allergy was saved can no longer be previewed or ordered', async () => {
    const token = await newUser({ diet: 'nonveg' })
    const { client, call } = await mcp(token)
    await call('add_to_cart', { dishId: dishWith('dairy').id })
    const { confirmationId } = (await call('preview_order')).data
    assert.ok(confirmationId)
    assert.equal((await api('/api/me', token, 'PATCH', { allergens: ['milk'] })).status, 200)
    assert.equal((await call('view_cart')).data.items[0].eligible, false)
    assert.equal((await call('preview_order')).data.error.code, 'ALLERGEN_VIOLATION')
    assert.ok((await call('place_order', { confirmationId, acknowledgeHighValue: true, acknowledgeOverBudget: true })).isError)
    assert.equal(await orders(token), 0)
    await client.close()
  })

  test('checkout itself checks the dish again', async () => {
    const token = await newUser({ allergens: ['prawns'] })
    const { client, call } = await mcp(token)
    await call('add_to_cart', { dishId: 'D0001' })
    const { confirmationId } = (await call('preview_order')).data
    const [dish] = await h.db.select().from(schema.dishes).where(eq(schema.dishes.id, 'D0001'))
    await h.db.update(schema.dishes).set({ allergens: ['shellfish'] }).where(eq(schema.dishes.id, 'D0001'))
    try {
      assert.equal((await call('place_order', { confirmationId })).data.error.code, 'ALLERGEN_VIOLATION')
      assert.equal(await orders(token), 0)
    } finally {
      await h.db.update(schema.dishes).set({ allergens: dish!.allergens }).where(eq(schema.dishes.id, 'D0001'))
    }
    // With the label restored the same confirmation works, so the refusal above was the allergen check.
    assert.equal((await call('place_order', { confirmationId })).data.order.status, 'PLACED')
    await client.close()
  })
})

describe('words sent with a search or menu request', () => {
  test('they give the same answer as the dataset’s name, over MCP and REST', async () => {
    const city = cityWith(['dairy', 'shellfish'])
    const token = await newUser({ diet: 'nonveg', city })
    const { client, call } = await mcp(token)
    const { restaurant_id: restaurantId } = dishWith('shellfish', city)
    for (const [word, names] of [['Milk', ['dairy']], ['nuts', ['peanut', 'tree_nut']], ['tree nuts', ['tree_nut']], ['shrimp', ['shellfish']]] as const) {
      const search = await call('search_restaurants', { allergens: [word], limit: 200 })
      assert.ok(search.data.restaurants?.length > 0, word)
      assert.deepEqual(search.data, (await call('search_restaurants', { allergens: names, limit: 200 })).data)
      assert.deepEqual((await call('get_menu', { restaurantId, allergens: [word] })).data, (await call('get_menu', { restaurantId, allergens: names })).data)
      const rest = (list: readonly string[]) => api(`/api/restaurants?city=${city}&limit=200&allergens=${encodeURIComponent(list.join(','))}`, token)
      assert.equal((await rest([word])).status, 200, word)
      assert.deepEqual((await rest([word])).json, (await rest(names)).json)
    }
    // They cover that one request only.
    assert.deepEqual(await saved(token), [])
    await client.close()
  })

  test('an unsupported word is refused with its name, and no results are returned', async () => {
    const token = await newUser()
    const { client, call } = await mcp(token)
    for (const [tool, args] of [['search_restaurants', {}], ['get_menu', { restaurantId: 'R001' }]] as const) {
      const { isError, data } = await call(tool, { ...args, allergens: ['peanuts', 'sesame'] })
      assert.deepEqual([isError, data.error.code, data.error.details?.unsupported, data.restaurants ?? data.items], [true, 'UNSUPPORTED_ALLERGEN', ['sesame'], undefined])
      assert.match(data.error.message, /"sesame"/)
    }
    await client.close()
  })
})
