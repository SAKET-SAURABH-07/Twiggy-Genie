/** "Dahi" and "दही" through real REST, MCP, cart and checkout: they protect exactly as "dairy" does. */
import assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import { loadDataset } from '../../../src/db/dataset.ts'
import * as schema from '../../../src/db/schema/index.ts'
import { activeChatRestrictions } from '../../../src/domain/chat-restrictions.ts'
import { createHarness } from '../../support/harness.ts'

/** 19:30 IST tomorrow: restaurants are open and new confirmations have not expired. */
const n = new Date()
const DINNER = new Date(Date.UTC(n.getUTCFullYear(), n.getUTCMonth(), n.getUTCDate() + 1, 14, 0))
const h = createHarness(() => ({ clock: () => DINNER }))
const { api, newUser, mcp } = h

const dataset = loadDataset()
const open = new Set(dataset.restaurants.filter((r) => r.is_open && r.city === 'Bengaluru').map((r) => r.id))
const dairyDish = dataset.dishes.find((d) => open.has(d.restaurant_id) && (d.allergens as string[]).includes('dairy'))!
const profileOf = async (token: string) => (await api('/api/me', token)).json.profile

for (const word of ['dahi', 'दही']) {
  describe(`"${word}"`, () => {
    test('is saved as dairy, and search, menu and cart keep dairy out', async () => {
      const token = await newUser({ diet: 'nonveg', allergens: [word] })
      assert.deepEqual((await profileOf(token)).allergens, ['dairy'])
      const { client, call } = await mcp(token)
      const found = (await call('search_restaurants', { limit: 200 })).data.restaurants
      const menu = (await call('get_menu', { restaurantId: dairyDish.restaurant_id })).data
      const shown = [...found.flatMap((r: any) => r.matchingDishes ?? []), ...menu.items]
      assert.ok(shown.length > 0 && menu.hiddenByPreferences > 0)
      assert.ok(shown.every((d: any) => !d.allergens.includes('dairy')))
      assert.equal((await call('add_to_cart', { dishId: dairyDish.id })).data.error.code, 'ALLERGEN_VIOLATION')
      const rest = await api('/api/cart/items', token, 'POST', { dishId: dairyDish.id, restaurantId: dairyDish.restaurant_id, quantity: 1 })
      assert.equal(rest.json.error.code, 'ALLERGEN_VIOLATION')
      await client.close()
    })

    test('sent with one request, it answers as "dairy" does and saves nothing', async () => {
      const token = await newUser({ diet: 'nonveg' })
      const { client, call } = await mcp(token)
      for (const [tool, args] of [['search_restaurants', { limit: 200 }], ['get_menu', { restaurantId: dairyDish.restaurant_id }]] as const) {
        const result = await call(tool, { ...args, allergens: [word] })
        assert.ok(!result.isError, JSON.stringify(result.data))
        assert.deepEqual(result.data, (await call(tool, { ...args, allergens: ['dairy'] })).data)
      }
      const rest = (allergen: string) => api(`/api/restaurants?city=Bengaluru&limit=200&allergens=${encodeURIComponent(allergen)}`, token)
      assert.equal((await rest(word)).status, 200)
      assert.deepEqual((await rest(word)).json, (await rest('dairy')).json)
      assert.deepEqual((await profileOf(token)).allergens, [])
      await client.close()
    })

    test('saved after the order was prepared, it stops the preview and the order', async () => {
      const token = await newUser({ diet: 'nonveg' })
      const { client, call } = await mcp(token)
      await call('add_to_cart', { dishId: dairyDish.id })
      const { confirmationId } = (await call('preview_order')).data
      assert.ok(confirmationId)
      assert.equal((await api('/api/me', token, 'PATCH', { allergens: [word] })).status, 200)
      assert.equal((await call('view_cart')).data.items[0].eligible, false)
      assert.equal((await call('preview_order')).data.error.code, 'ALLERGEN_VIOLATION')
      assert.ok((await call('place_order', { confirmationId, acknowledgeHighValue: true, acknowledgeOverBudget: true })).isError)
      assert.equal((await api('/api/orders', token)).json.orders.length, 0)
      await client.close()
    })

    test('said in chat, it is read back as dairy', async () => {
      const token = await newUser()
      const { userId } = await profileOf(token)
      const [conversation] = await h.db.insert(schema.conversations).values({ userId }).returning()
      await h.db.insert(schema.messages).values({ conversationId: conversation!.id, role: 'user', content: `mujhe ${word} se allergy hai` })
      const chat = await activeChatRestrictions(h.db, userId)
      assert.deepEqual([chat.allergens, chat.unsupported], [['dairy'], []])
    })
  })
}
