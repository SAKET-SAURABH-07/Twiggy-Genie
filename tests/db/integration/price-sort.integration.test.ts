/** QA-01: "price_low" means the cheapest matching dish first, through REST and MCP alike. */
import assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import { createHarness } from '../../support/harness.ts'

// 1 pm in India, when restaurants are open.
const h = createHarness(() => ({ clock: () => new Date('2026-12-24T07:30:00Z') }))

const lowest = (r: any) => Math.min(...r.matchingDishes.map((d: any) => d.pricePaise))
const rising = (list: number[]) => assert.deepEqual(list, [...list].sort((a, b) => a - b))
const search = async (token: string, query: string) => (await h.api(`/api/restaurants?sort=price_low${query}`, token)).json

describe('sort=price_low', () => {
  test('is ordered by the cheapest dish the customer can eat, and that dish comes first', async () => {
    for (const profile of [{ diet: 'veg', allergens: ['peanut'] }, { diet: 'nonveg' }, { diet: 'jain', allergens: ['dairy'] }]) {
      const token = await h.newUser(profile)
      const { restaurants } = await search(token, '&city=Bengaluru&openNow=true')
      assert.ok(restaurants.length > 5)
      rising(restaurants.map(lowest))
      for (const r of restaurants) {
        const menu = (await h.api(`/api/restaurants/${r.id}/menu`, token)).json.items
        assert.equal(r.matchingDishes[0].pricePaise, Math.min(...menu.map((d: any) => d.pricePaise)), r.id)
        // The saved rules still decide what is listed at all.
        assert.ok(r.matchingDishes.every((d: any) => menu.some((m: any) => m.id === d.id)))
      }
    }
  })

  test('compares only the dishes that match the search and the filters', async () => {
    const token = await h.newUser({ diet: 'nonveg' })
    const { restaurants } = await search(token, '&city=Bengaluru&dishQuery=chicken')
    assert.ok(restaurants.length > 2)
    rising(restaurants.filter((r: any) => r.isOrderable).map(lowest))
    for (const r of restaurants) {
      assert.ok(r.matchingDishes.every((d: any) => /chicken/i.test(d.name)))
      const all = (await h.api(`/api/restaurants/${r.id}/menu?dishQuery=chicken`, token)).json.items
      assert.equal(lowest(r), Math.min(...all.map((d: any) => d.pricePaise)))
    }
    const quick = (await search(token, '&city=Bengaluru&openNow=true&maxEtaMinutes=35')).restaurants
    rising(quick.map(lowest))
    assert.ok(quick.every((r: any) => r.matchingDishes.every((d: any) => d.etaMinutes <= 35)))
  })

  test('stays in order across pages, and restaurants that cannot take orders still come last', async () => {
    const token = await h.newUser({ diet: 'nonveg' })
    const all = (await search(token, '&city=Bengaluru')).restaurants
    const pages = [...(await search(token, '&city=Bengaluru&limit=5')).restaurants, ...(await search(token, '&city=Bengaluru&limit=200&offset=5')).restaurants]
    assert.deepEqual(pages.map((r: any) => r.id), all.map((r: any) => r.id))
    const open = all.filter((r: any) => r.isOrderable)
    assert.deepEqual(all.slice(0, open.length), open)
    rising(open.map(lowest))
    rising(all.slice(open.length).map(lowest))
  })

  test('is the same for an MCP client, and the other orders are unchanged', async () => {
    const token = await h.newUser({ diet: 'nonveg' })
    const mcp = await h.mcp(token)
    const { data } = await mcp.call('search_restaurants', { sort: 'price_low', openNow: true })
    rising(data.restaurants.map(lowest))
    await mcp.client.close()
    const best = (await h.api('/api/restaurants?city=Bengaluru&openNow=true&sort=rating', token)).json.restaurants
    rising(best.map((r: any) => -Number(r.rating)))
    for (const r of best) assert.equal(Number(r.matchingDishes[0].rating), Math.max(...r.matchingDishes.map((d: any) => Number(d.rating))))
  })
})
