/** Faults found by checking the live site against the brief on 26 December 2026, one test each. */
import assert from 'node:assert/strict'
import { beforeEach, describe, test } from 'node:test'
import { createHarness } from '../../support/harness.ts'

/** 1 pm in India tomorrow: restaurants are open and a new confirmation has not expired. */
const lunch = () => { const n = new Date(); return new Date(Date.UTC(n.getUTCFullYear(), n.getUTCMonth(), n.getUTCDate() + 1, 7, 30)) }
let now = lunch()
const h = createHarness(() => ({ clock: () => now }))
const { api, newUser, chat } = h
beforeEach(() => { now = lunch() })

const ADD_AND_PREPARE = (text: string) => h.script(({ outputs }) =>
  outputs.length === 0 ? { tools: [{ name: 'add_to_cart', args: { dishId: 'D0001', quantity: 1 } }] }
    : outputs.length === 1 ? { tools: [{ name: 'preview_order' }] }
    : { text })

describe('a prepared order', () => {
  test('still names its dishes after the sentence that did was taken out as a safety promise', async () => {
    const token = await newUser({ allergens: ['peanut'] })
    ADD_AND_PREPARE('Mysore Masala Dosa has no peanuts. The total is ₹373. Shall I place this order?')
    const turn = await chat(token, 'order it for me')
    const [item] = turn.preview.snapshot.items
    assert.ok(turn.reply.startsWith(`This order is 1 × ${item.name} from ${turn.preview.snapshot.restaurant.name}.`), turn.reply)
  })

  test('a reply that names the dish already is left alone', async () => {
    const token = await newUser()
    ADD_AND_PREPARE('Mysore Masala Dosa is ready, ₹373 in total. Shall I place this order?')
    const turn = await chat(token, 'order it for me')
    assert.doesNotMatch(turn.reply, /This order is/)
  })
})

describe('a yes after the order went through', () => {
  test('gives the model no tools, so nothing can be added again', async () => {
    const token = await newUser()
    ADD_AND_PREPARE('Shall I place this order?')
    const first = await chat(token, 'order it for me')
    await chat(token, 'yes', first.conversationId)
    h.script(() => ({ tools: [{ name: 'add_to_cart', args: { dishId: 'D0001', quantity: 1 } }] }))
    h.llm.requests.length = 0
    await chat(token, 'yes', first.conversationId)
    assert.equal(h.llm.requests[0]!.tools?.length ?? 0, 0)
    assert.deepEqual((await api('/api/cart', token)).json.items, [])
    assert.equal((await api('/api/orders', token)).json.orders.length, 1)
  })
})

describe('"the first one" with nothing listed', () => {
  for (const message of ['add the first one', 'pehla wala add karo', 'the second one please']) {
    test(`"${message}" is asked about, and the model adds nothing`, async () => {
      const token = await newUser()
      h.script(() => ({ tools: [{ name: 'add_to_cart', args: { dishId: 'D0001', quantity: 1 } }] }))
      const turn = await chat(token, message)
      assert.match(turn.reply, /dish/i)
      assert.match(turn.reply, /\?/)
      assert.deepEqual((await api('/api/cart', token)).json.items, [])
    })
  }
})

describe('REST search', () => {
  const search = async (token: string, query = '') => (await api(`/api/restaurants?limit=200${query}`, token)).json

  test('without a city looks in the customer’s own city, as MCP does', async () => {
    const token = await newUser({ city: 'Pune', diet: 'nonveg' })
    const cities = new Set((await search(token)).restaurants.map((r: any) => r.city))
    assert.deepEqual([...cities], ['Pune'])
    assert.ok((await search(token, '&city=Delhi')).restaurants.every((r: any) => r.city === 'Delhi'))
  })

  test('takes the plain filter names too, instead of ignoring them', async () => {
    const token = await newUser({ diet: 'nonveg' })
    const dishes = async (query: string) => (await search(token, query)).restaurants.flatMap((r: any) => r.matchingDishes)
    assert.ok((await dishes('&veg=true')).every((d: any) => d.vegType === 'veg'))
    assert.ok((await dishes('&maxPrice=150')).every((d: any) => d.pricePaise <= 15000))
    assert.ok((await dishes('&maxEta=35')).every((d: any) => d.etaMinutes <= 35))
    assert.ok((await search(token, '&rating=4.5')).restaurants.every((r: any) => Number(r.rating) >= 4.5))
  })
})

describe('REST cart', () => {
  test('a dish can be added by its id alone', async () => {
    const token = await newUser()
    const added = await api('/api/cart/items', token, 'POST', { dishId: 'D0001' })
    assert.deepEqual([added.status, added.json.items?.[0]?.dishId], [200, 'D0001'])
  })
})

describe('your usual', () => {
  test('is left out after moving to another city, where it cannot be ordered', async () => {
    const token = await newUser()
    ADD_AND_PREPARE('Shall I place this order?')
    const first = await chat(token, 'order it for me')
    await chat(token, 'yes', first.conversationId)
    assert.ok((await api('/api/suggestions', token)).json.usual)
    await api('/api/me', token, 'PATCH', { city: 'Pune' })
    assert.equal((await api('/api/suggestions', token)).json.usual, null)
  })
})

describe('REST cancel', () => {
  test('needs no reason, as over MCP, and still refuses an unknown field', async () => {
    const token = await newUser()
    ADD_AND_PREPARE('Shall I place this order?')
    for (const body of [undefined, {}]) {
      const first = await chat(token, 'order it for me')
      const { order } = await chat(token, 'yes', first.conversationId)
      assert.equal((await api(`/api/orders/${order.id}/cancel`, token, 'POST', { why: 'x' })).status, 400)
      const done = await api(`/api/orders/${order.id}/cancel`, token, 'POST', body)
      assert.equal(done.json.order?.status, 'CANCELLED', JSON.stringify(done.json))
      assert.equal(done.json.order.cancellationReason, 'No reason given')
    }
  })
})
