import assert from 'node:assert/strict'
import { after, before, describe, test } from 'node:test'
import type { AddressInfo } from 'node:net'
import { serve, type ServerType } from '@hono/node-server'
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client'
import { Client as V1Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport as V1Transport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { eq, sql } from 'drizzle-orm'
import { migrate } from 'drizzle-orm/node-postgres/migrator'
import { createDatabase, type Database } from '../../../src/db/client.ts'
import { loadDataset } from '../../../src/db/dataset.ts'
import { requireDatabaseUrl } from '../../../src/db/env.ts'
import { MIGRATIONS_DIR } from '../../../src/db/paths.ts'
import * as schema from '../../../src/db/schema/index.ts'
import { seedCatalogue } from '../../../src/db/seed.ts'
import { CITY_CENTRES, estimateTravel } from '../../../src/domain/delivery-eta.ts'
import { autoAdvanceOrders } from '../../../src/domain/simulator-service.ts'
import { createApp } from '../../../src/server/app.ts'
import { createScriptedLlm, type ScriptContext } from '../../support/scripted-llm.ts'

const url = requireDatabaseUrl(process.env['TEST_DATABASE_URL'], 'TEST_DATABASE_URL')
if (!/(?:^|[_-])test(?:$|[_-])/i.test(new URL(url).pathname.slice(1))) throw new Error('Refusing to reset a non-test database')

// 13:00 IST: every 10:00-23:00 restaurant is open.
const LUNCH = ((n: Date) => { const t = Date.UTC(n.getUTCFullYear(), n.getUTCMonth(), n.getUTCDate() + 1, 7, 30); return () => new Date(t) })(new Date())

let connection: ReturnType<typeof createDatabase>
let db: Database
let base: string
let clientConsentBase: string
const servers: ServerType[] = []
let script: (context: ScriptContext) => ReturnType<Parameters<typeof createScriptedLlm>[0]> = () => ({ text: 'ok' })
const llm = createScriptedLlm((context) => script(context))

async function listen(app: ReturnType<typeof createApp>): Promise<string> {
  return await new Promise((resolve) => {
    const server = serve({ fetch: app.fetch, port: 0, hostname: '127.0.0.1' }, () =>
      resolve(`http://127.0.0.1:${(server.address() as AddressInfo).port}`),
    )
    servers.push(server)
  })
}

before(async () => {
  connection = createDatabase(url, { max: 16 })
  db = connection.db
  await db.execute(sql`DROP SCHEMA IF EXISTS public CASCADE`)
  await db.execute(sql`DROP SCHEMA IF EXISTS drizzle CASCADE`)
  await db.execute(sql`CREATE SCHEMA public`)
  await migrate(db, { migrationsFolder: MIGRATIONS_DIR })
  await seedCatalogue(db, loadDataset())
  const common = { db, allowedOriginHostnames: [], clock: LUNCH, llmClient: llm.client, publicBaseUrl: 'https://twiggy.example' }
  // `app` consent here; the default (`client`) is covered beside it and in brief-features.
  base = await listen(createApp({ ...common, placeOrderConsent: 'app' }))
  clientConsentBase = await listen(createApp({ ...common, placeOrderConsent: 'client' }))
})
after(async () => {
  for (const server of servers) server.close()
  await connection.close()
})

async function api(path: string, token?: string, method = 'GET', body?: unknown, origin = base) {
  const response = await fetch(origin + path, {
    method,
    headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), ...(body ? { 'content-type': 'application/json' } : {}) },
    ...(body ? { body: JSON.stringify(body) } : {}),
  })
  return { status: response.status, headers: response.headers, json: (await response.json().catch(() => null)) as any }
}
const newUser = async (profile: Record<string, unknown> = {}) =>
  (await api('/api/eval/token', undefined, 'POST', { diet: 'veg', allergens: [], city: 'Bengaluru', ...profile })).json.token as string

async function mcp(token: string, origin = base) {
  const client = new Client({ name: 'test', version: '1' })
  await client.connect(
    new StreamableHTTPClientTransport(new URL(`${origin}/mcp`), { requestInit: { headers: { Authorization: `Bearer ${token}` } } }),
  )
  const call = async (name: string, args: Record<string, unknown> = {}) => {
    const result = await client.callTool({ name, arguments: args })
    return { isError: result.isError === true, data: result.structuredContent as any }
  }
  return { client, call }
}

async function chat(token: string, message: string, conversationId?: string) {
  const response = await fetch(`${base}/api/genie/chat?stream=true`, {
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', accept: 'text/event-stream' },
    body: JSON.stringify({ message, ...(conversationId ? { conversationId } : {}) }),
  })
  assert.equal(response.status, 200)
  const events = (await response.text())
    .split('\n\n')
    .flatMap((frame) => frame.split('\n').filter((line) => line.startsWith('data:')).map((line) => JSON.parse(line.slice(5))))
  return { events, done: events.find((e) => e.type === 'done') }
}

async function placeOrder(token: string, quantity = 1, extra: Record<string, unknown> = {}) {
  await api('/api/cart/items', token, 'POST', { restaurantId: 'R001', dishId: 'D0001', quantity })
  const preview = (await api('/api/orders/preview', token, 'POST')).json
  for (const kind of preview.highValue ? ['NORMAL', 'HIGH_VALUE'] : ['NORMAL']) {
    await api(`/api/orders/confirmations/${preview.confirmationId}/approve`, token, 'POST', { kind, snapshotHash: preview.snapshotHash })
  }
  const placed = await api('/api/orders', token, 'POST', { confirmationId: preview.confirmationId, ...extra })
  return { preview, placed, order: placed.json.order }
}

describe('delivery ETA is preparation plus distance-based travel', () => {
  test('search, menu, cart, preview and order all agree, and distance changes the answer', async () => {
    const token = await newUser()
    const { restaurants } = (await api('/api/restaurants?city=Bengaluru', token)).json
    assert.ok(new Set(restaurants.map((r: any) => r.travelMinutes)).size > 3, 'travel time should differ by distance')
    const r001 = restaurants.find((r: any) => r.id === 'R001')
    const expected = estimateTravel(r001, { ...CITY_CENTRES.Bengaluru, basis: 'city_centre' })
    assert.equal(r001.travelMinutes, expected.travelMinutes)
    assert.equal(r001.travelBasis, 'city_centre')

    const menu = (await api('/api/restaurants/R001/menu', token)).json
    const dish = menu.items.find((d: any) => d.id === 'D0001')
    assert.equal(dish.etaMinutes, dish.prepMinutes + r001.travelMinutes)

    const { preview, order } = await placeOrder(token)
    assert.equal(preview.snapshot.restaurant.eta_minutes, dish.etaMinutes)
    assert.equal(order.etaMinutes, dish.etaMinutes)
    assert.equal(Date.parse(order.estimatedDeliveryAt) - Date.parse(order.createdAt), dish.etaMinutes * 60_000)
  })

  test('a saved location is used, must be in the city, invalidates prepared orders, and is dropped with the address', async () => {
    const token = await newUser()
    const r001 = (await api('/api/restaurants/R001', token)).json.restaurant
    await api('/api/cart/items', token, 'POST', { dishId: 'D0001', restaurantId: 'R001', quantity: 1 })
    const preview = (await api('/api/orders/preview', token, 'POST')).json
    const here = { lat: r001.lat, lng: r001.lng }
    assert.equal((await api('/api/me', token, 'PATCH', { deliveryLocation: here })).status, 200)
    assert.equal((await api(`/api/orders/confirmations/${preview.confirmationId}`, token)).status, 404)
    const moved = (await api('/api/restaurants/R001', token)).json.restaurant
    assert.equal(moved.travelBasis, 'customer_location')
    assert.ok(moved.travelMinutes < r001.travelMinutes)
    assert.equal((await api('/api/me', token, 'PATCH', { deliveryLocation: { lat: 19.07, lng: 72.87 } })).json.error.code, 'LOCATION_OUTSIDE_CITY')
    const updated = await api('/api/me', token, 'PATCH', { deliveryAddress: 'Somewhere else' })
    assert.equal(updated.json.profile.deliveryLocation, null)
  })

  test('browsing another city shows local times, never a 500 km ride, and ordering there is refused', async () => {
    const token = await newUser({ city: 'Hyderabad' })
    const { restaurants } = (await api('/api/restaurants?city=Bengaluru', token)).json
    assert.ok(restaurants.length > 0 && restaurants.every((r: any) => r.travelMinutes < 60 && r.travelBasis === 'city_centre'))
    const add = await api('/api/cart/items', token, 'POST', { restaurantId: 'R001', dishId: 'D0001', quantity: 1 })
    assert.equal(add.status, 422)
  })

  test('maxEtaMinutes filters by the real estimate', async () => {
    const token = await newUser()
    const { restaurants } = (await api('/api/restaurants?city=Bengaluru&maxEtaMinutes=30', token)).json
    assert.ok(restaurants.length > 0)
    for (const r of restaurants) for (const d of r.matchingDishes) assert.ok(d.prepMinutes + r.travelMinutes <= 30)
  })
})

describe('search and menus', () => {
  test('vegOnly works for a Jain customer instead of failing, and keeps Jain rules', async () => {
    const token = await newUser({ diet: 'jain' })
    const result = await api('/api/restaurants?city=Bengaluru&vegOnly=true', token)
    assert.equal(result.status, 200)
    for (const r of result.json.restaurants) for (const d of r.matchingDishes) assert.equal(d.jainFriendly, true)
  })

  test('wildcards are literal, word order is free, and a restaurant found by name suggests dishes', async () => {
    const token = await newUser({ diet: 'nonveg', city: 'Hyderabad' })
    assert.equal((await api('/api/restaurants?city=Hyderabad&q=%25', token)).json.total, 0)
    const a = (await api('/api/restaurants?city=Hyderabad&dishQuery=chicken%20biryani', token)).json
    const b = (await api('/api/restaurants?city=Hyderabad&dishQuery=biryani%20chicken', token)).json
    assert.ok(a.total > 0)
    assert.equal(a.total, b.total)
    const byName = (await api('/api/restaurants?city=Hyderabad&q=tiffin%20express', token)).json.restaurants
    assert.ok(byName.length > 0)
    assert.ok(byName.every((r: any) => r.matchingDishes.length > 0))
  })

  test('a closed restaurant asked for by name is reported as closed, not as missing', async () => {
    const token = await newUser()
    const closed = (await api('/api/restaurants?city=Bengaluru&q=Spice%20Junction%2013&openNow=true', token)).json
    assert.equal(closed.total, 0)
    assert.deepEqual(closed.closedMatches.map((r: any) => [r.id, r.reason]), [['R013', 'temporarily_closed']])
    const missing = (await api('/api/restaurants?city=Bengaluru&q=Nowhere%20Cafe&openNow=true', token)).json
    assert.equal(missing.closedMatches, undefined)
  })

  test('"dessert" finds desserts, though the dataset has no such category', async () => {
    const token = await newUser()
    const { restaurants } = (await api('/api/restaurants?city=Bengaluru&dishQuery=dessert&maxDishPrice=120', token)).json
    const names = restaurants.flatMap((r: any) => r.matchingDishes.map((d: any) => d.name))
    assert.ok(names.length > 0)
    for (const name of names) assert.match(name, /Gulab Jamun|Custard|Chikki|Brownie|Rasmalai/)
  })

  test('searching for a dish leads with restaurants that cook it', async () => {
    const token = await newUser({ diet: 'nonveg', city: 'Hyderabad' })
    const { restaurants } = (await api('/api/restaurants?city=Hyderabad&q=biryani&openNow=true', token)).json
    const cooks = restaurants.map((r: any) => r.matchingDishes.some((d: any) => /biryani/i.test(d.name)))
    assert.ok(cooks[0] && cooks.includes(false), 'the data has both kinds')
    assert.deepEqual(cooks, [...cooks].sort((x: boolean, y: boolean) => Number(y) - Number(x)))
  })

  test('open restaurants lead, sorting and paging are consistent', async () => {
    const token = await newUser({ diet: 'nonveg' })
    const all = (await api('/api/restaurants?city=Bengaluru', token)).json
    const flags = all.restaurants.map((r: any) => r.isOrderable)
    assert.deepEqual(flags, [...flags].sort((x: boolean, y: boolean) => Number(y) - Number(x)))
    const first = (await api('/api/restaurants?city=Bengaluru&limit=5', token)).json
    const second = (await api('/api/restaurants?city=Bengaluru&limit=5&offset=5', token)).json
    assert.equal(first.hasMore, true)
    assert.deepEqual([...first.restaurants, ...second.restaurants].map((r: any) => r.id), all.restaurants.slice(0, 10).map((r: any) => r.id))
    assert.equal((await api('/api/restaurants?sort=random', token)).status, 400)
  })

  test('a filtered menu always states what is missing', async () => {
    const token = await newUser({ diet: 'jain' })
    const menu = (await api('/api/restaurants/R001/menu', token)).json
    assert.equal(menu.totalDishes, 25)
    assert.equal(menu.items.length + menu.hiddenByPreferences + menu.hiddenByFilters, 25)
    assert.equal(menu.isPartialMenu, true)
    const narrowed = (await api('/api/restaurants/R001/menu?maxDishPrice=1', token)).json
    assert.equal(narrowed.items.length, 0)
    assert.equal(narrowed.hiddenByFilters, menu.items.length)
  })

  test('no diet or allergen combination ever returns an unsafe dish', async () => {
    const dataset = loadDataset()
    const byId = new Map(dataset.dishes.map((d) => [d.id, d]))
    const allows: Record<string, (d: any) => boolean> = {
      veg: (d) => d.veg_type === 'veg',
      eggetarian: (d) => d.veg_type !== 'nonveg',
      jain: (d) => d.veg_type === 'veg' && d.jain_friendly,
      nonveg: () => true,
    }
    for (const diet of Object.keys(allows)) {
      for (const allergens of [[], ['dairy'], ['egg', 'gluten'], ['peanut', 'shellfish', 'soy', 'tree_nut']]) {
        const token = await newUser({ diet, allergens })
        const { restaurants } = (await api('/api/restaurants', token)).json
        const menus = await Promise.all(['R001', 'R003', 'R007', 'R016', 'R040'].map((id) => api(`/api/restaurants/${id}/menu`, token)))
        const seen = [...restaurants.flatMap((r: any) => r.matchingDishes), ...menus.flatMap((m) => m.json.items)]
        for (const { id } of seen) {
          const dish = byId.get(id)!
          assert.ok(allows[diet]!(dish) && !dish.allergens.some((a) => allergens.includes(a)), `${diet}/${allergens}: ${dish.name}`)
        }
      }
    }
  })
})

describe('checkout', () => {
  test('retrying with the same key returns the same order; the key cannot be reused elsewhere', async () => {
    const token = await newUser()
    const { preview, order } = await placeOrder(token, 1, { idempotencyKey: 'key-1' })
    const again = await api('/api/orders', token, 'POST', { confirmationId: preview.confirmationId, idempotencyKey: 'key-1' })
    assert.equal(again.status, 201)
    assert.equal(again.json.order.id, order.id)
    const used = await api('/api/orders', token, 'POST', { confirmationId: preview.confirmationId })
    assert.equal(used.json.error.code, 'CONFIRMATION_ALREADY_CONSUMED')
    assert.equal(used.json.error.details.orderId, order.id)
    const other = await placeOrder(token, 1, { idempotencyKey: 'key-1' })
    assert.equal(other.placed.json.error.code, 'IDEMPOTENCY_KEY_CONFLICT')
    assert.equal((await api('/api/orders', token)).json.orders.length, 1)
  })

  test('twelve parallel checkouts of one confirmation create exactly one order', async () => {
    const token = await newUser()
    await api('/api/cart/items', token, 'POST', { dishId: 'D0001', restaurantId: 'R001', quantity: 1 })
    const p = (await api('/api/orders/preview', token, 'POST')).json
    await api(`/api/orders/confirmations/${p.confirmationId}/approve`, token, 'POST', { kind: 'NORMAL', snapshotHash: p.snapshotHash })
    const results = await Promise.all(
      Array.from({ length: 12 }, () => api('/api/orders', token, 'POST', { confirmationId: p.confirmationId, idempotencyKey: 'same' })),
    )
    assert.ok(results.every((r) => r.status === 201), JSON.stringify(results.map((r) => r.json?.error?.code)))
    assert.equal(new Set(results.map((r) => r.json.order.id)).size, 1)
    assert.equal((await api('/api/orders', token)).json.orders.length, 1)
  })

  test('cart edits racing a checkout never change what was approved', async () => {
    for (let round = 0; round < 5; round++) {
      const token = await newUser()
      await api('/api/cart/items', token, 'POST', { dishId: 'D0001', restaurantId: 'R001', quantity: 1 })
      const p = (await api('/api/orders/preview', token, 'POST')).json
      await api(`/api/orders/confirmations/${p.confirmationId}/approve`, token, 'POST', { kind: 'NORMAL', snapshotHash: p.snapshotHash })
      const [placed] = await Promise.all([
        api('/api/orders', token, 'POST', { confirmationId: p.confirmationId }),
        api('/api/cart/items/D0001', token, 'PATCH', { quantity: 9 }),
      ])
      if (placed.status === 201) assert.equal(placed.json.order.total, p.total)
      else assert.equal(placed.json.error.code, 'CART_CHANGED')
    }
  })

  test('₹2,000 exactly needs no extra acknowledgement; one paisa more does', async () => {
    for (const [price, high] of [['1970.00', false], ['1970.01', true]] as const) {
      const token = await newUser()
      await db.update(schema.dishes).set({ price }).where(eq(schema.dishes.id, 'D0001'))
      try {
        await api('/api/cart/items', token, 'POST', { dishId: 'D0001', restaurantId: 'R001', quantity: 1 })
        assert.equal((await api('/api/orders/preview', token, 'POST')).json.highValue, high, price)
      } finally {
        await db.update(schema.dishes).set({ price: '343.00' }).where(eq(schema.dishes.id, 'D0001'))
      }
    }
  })

  test('a price change after approval blocks the order and creates nothing', async () => {
    const token = await newUser()
    await api('/api/cart/items', token, 'POST', { dishId: 'D0001', restaurantId: 'R001', quantity: 1 })
    const p = (await api('/api/orders/preview', token, 'POST')).json
    await api(`/api/orders/confirmations/${p.confirmationId}/approve`, token, 'POST', { kind: 'NORMAL', snapshotHash: p.snapshotHash })
    await db.update(schema.dishes).set({ price: '344.00' }).where(eq(schema.dishes.id, 'D0001'))
    try {
      const placed = await api('/api/orders', token, 'POST', { confirmationId: p.confirmationId })
      assert.equal(placed.json.error.code, 'SNAPSHOT_MISMATCH')
      assert.equal((await api('/api/orders', token)).json.orders.length, 0)
      assert.equal((await api(`/api/orders/confirmations/${p.confirmationId}`, token)).json.state, 'PENDING')
    } finally {
      await db.update(schema.dishes).set({ price: '343.00' }).where(eq(schema.dishes.id, 'D0001'))
    }
  })

  test('an expired confirmation can be neither approved nor placed', async () => {
    const token = await newUser()
    await api('/api/cart/items', token, 'POST', { dishId: 'D0001', restaurantId: 'R001', quantity: 1 })
    const userId = (await api('/api/me', token)).json.userId
    const app = createApp({ db, allowedOriginHostnames: [], clock: () => new Date(Date.now() - 11 * 60_000), llmClient: llm.client })
    // R001 opens at 10:00; force hours open so only expiry is under test.
    await db.update(schema.restaurants).set({ openHours: '00:00-23:59' }).where(eq(schema.restaurants.id, 'R001'))
    try {
      const response = await app.request('/api/orders/preview', { method: 'POST', headers: { authorization: `Bearer ${token}` } })
      const p = (await response.json()) as any
      assert.equal(p.snapshot.user_id, userId)
      const approve = await api(`/api/orders/confirmations/${p.confirmationId}/approve`, token, 'POST', { kind: 'NORMAL', snapshotHash: p.snapshotHash })
      assert.equal(approve.json.error.code, 'CONFIRMATION_EXPIRED')
      assert.equal((await api('/api/orders', token, 'POST', { confirmationId: p.confirmationId })).json.error.code, 'CONFIRMATION_EXPIRED')
      assert.equal((await api(`/api/orders/confirmations/${p.confirmationId}`, token)).json.state, 'EXPIRED')
    } finally {
      await db.update(schema.restaurants).set({ openHours: '10:00-23:00' }).where(eq(schema.restaurants.id, 'R001'))
    }
  })

  test('orders carry the restaurant name, diet marks and whether they can be cancelled', async () => {
    const token = await newUser()
    const { order } = await placeOrder(token)
    assert.equal(order.restaurantName, 'Chaat Hub 1')
    assert.equal(order.items[0].vegType, 'veg')
    assert.equal(order.canCancel, true)
    const cancelled = await api(`/api/orders/${order.id}/cancel`, token, 'POST', { reason: 'Ordered by mistake' })
    assert.equal(cancelled.json.order.canCancel, false)
  })

  test('restaurants open past midnight take orders at 01:00 and refuse at 03:00', async () => {
    const token = await newUser({ diet: 'nonveg', city: 'Hyderabad' })
    const at = (iso: string) => createApp({ db, allowedOriginHostnames: [], clock: () => new Date(iso), llmClient: llm.client })
    const add = async (iso: string) =>
      (await at(iso).request('/api/cart/items', {
        method: 'POST',
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        body: JSON.stringify({ dishId: 'D0976', quantity: 1, restaurantId: 'R040' }),
      })).status
    assert.equal(await add('2026-12-22T19:30:00Z'), 200) // 01:00 IST, open 18:00-02:00
    assert.equal(await add('2026-12-22T21:30:00Z'), 422) // 03:00 IST
  })
})

describe('user isolation', () => {
  test('one customer can never read or act on another’s confirmation, order or conversation', async () => {
    const alice = await newUser()
    const mallory = await newUser()
    const { preview, order } = await placeOrder(alice)
    script = () => ({ text: 'hello' })
    const { done } = await chat(alice, 'hi')
    for (const [path, method, body] of [
      [`/api/orders/confirmations/${preview.confirmationId}`, 'GET', undefined],
      [`/api/orders/confirmations/${preview.confirmationId}/approve`, 'POST', { kind: 'NORMAL', snapshotHash: preview.snapshotHash }],
      ['/api/orders', 'POST', { confirmationId: preview.confirmationId }],
      [`/api/orders/${order.id}`, 'GET', undefined],
      [`/api/orders/${order.id}/track`, 'GET', undefined],
      [`/api/orders/${order.id}/cancel`, 'POST', { reason: 'x' }],
      [`/api/genie/conversations/${done.conversationId}`, 'GET', undefined],
      ['/api/genie/chat', 'POST', { message: 'hi', conversationId: done.conversationId }],
    ] as const) {
      assert.equal((await api(path, mallory, method, body)).status, 404, `${method} ${path}`)
    }
    assert.equal((await api('/api/orders', mallory)).json.orders.length, 0)
    assert.equal((await api('/api/cart', mallory)).json.items.length, 0)
    const { call, client } = await mcp(mallory)
    for (const [name, args] of [
      ['track_order', { orderId: order.id }],
      ['cancel_order', { orderId: order.id, reason: 'x' }],
      ['place_order', { confirmationId: preview.confirmationId }],
    ] as const) {
      const result = await call(name, args)
      assert.ok(result.isError && /NOT_FOUND$/.test(result.data.error.code), name)
    }
    await client.close()
  })
})

describe('MCP', () => {
  test('snake_case arguments work, restaurantId is optional, and errors are structured', async () => {
    const { client, call } = await mcp(await newUser())
    assert.equal((await call('get_menu', { restaurant_id: 'R001' })).data.restaurant.id, 'R001')
    assert.equal((await call('add_to_cart', { dish_id: 'D0001' })).data.items[0].quantity, 1)
    assert.equal((await call('add_to_cart', { dish_id: 'D0001', restaurant_id: 'R002' })).isError, true)
    for (const [name, args, code] of [
      ['get_menu', { restaurantId: 'R999' }, 'RESTAURANT_NOT_FOUND'],
      ['add_to_cart', { dishId: 'D9999' }, 'DISH_NOT_FOUND'],
      ['place_order', { confirmationId: 'made-up' }, 'CONFIRMATION_NOT_FOUND'],
      ['place_order', { confirmationId: '11111111-2222-4333-8444-555555555555' }, 'CONFIRMATION_NOT_FOUND'],
      ['track_order', { orderId: 'nope' }, 'ORDER_NOT_FOUND'],
    ] as const) {
      const result = await call(name, args)
      assert.equal(result.isError, true)
      assert.equal(result.data.error.code, code)
    }
    await client.close()
  })

  test('every tool publishes input and output schemas, and older SDK clients accept results and errors', async () => {
    const client = new V1Client({ name: 'v1', version: '1' })
    await client.connect(
      new V1Transport(new URL(`${base}/mcp`), { requestInit: { headers: { Authorization: `Bearer ${await newUser()}` } } }) as any,
    )
    const { tools } = await client.listTools()
    assert.equal(tools.length, 13)
    for (const tool of tools) assert.ok(tool.outputSchema && tool.inputSchema && tool.description, tool.name)
    // The 1.x client validates structured content against the output schema itself.
    assert.ok(!(await client.callTool({ name: 'search_restaurants', arguments: { city: 'Bengaluru' } })).isError)
    assert.ok(!(await client.callTool({ name: 'view_cart', arguments: {} })).isError)
    assert.equal((await client.callTool({ name: 'track_order', arguments: { orderId: 'x' } })).isError, true)
    await client.close()
  })

  test('cart tools set an exact quantity, remove, and clear', async () => {
    const { client, call } = await mcp(await newUser())
    await call('add_to_cart', { dishId: 'D0001', quantity: 3 })
    assert.equal((await call('update_cart_item', { dishId: 'D0001', quantity: 1 })).data.items[0].quantity, 1)
    assert.equal((await call('update_cart_item', { dishId: 'D0001', quantity: 0 })).data.items.length, 0)
    await call('add_to_cart', { dishId: 'D0001' })
    assert.equal((await call('clear_cart')).data.items.length, 0)
    await client.close()
  })

  test('app consent: an external client prepares, the customer approves in the app, the client places', async () => {
    const token = await newUser()
    const { client, call } = await mcp(token)
    await call('add_to_cart', { dishId: 'D0001' })
    const preview = (await call('preview_order')).data
    assert.equal(preview.confirmation_id, preview.confirmationId)
    assert.equal(preview.reviewUrl, `https://twiggy.example/#/review/${preview.confirmationId}`)
    const early = await call('place_order', { confirmationId: preview.confirmationId, acknowledgeHighValue: true })
    assert.equal(early.data.error.code, 'APPROVAL_REQUIRED')
    assert.equal(early.data.error.details.reviewUrl, preview.reviewUrl)
    const inApp = (await api(`/api/orders/confirmations/${preview.confirmationId}`, token)).json
    assert.equal(inApp.total, preview.total)
    await api(`/api/orders/confirmations/${preview.confirmationId}/approve`, token, 'POST', { kind: 'NORMAL', snapshotHash: inApp.snapshotHash })
    const placed = await call('place_order', { confirmation_id: preview.confirmationId })
    assert.equal(placed.data.order.status, 'PLACED')
    assert.equal((await call('list_orders')).data.orders[0].id, placed.data.order.id)
    await client.close()
  })

  test('client consent: still needs a real confirmation, a separate yes above ₹2,000, and works once', async () => {
    const token = await newUser()
    const { client, call } = await mcp(token, clientConsentBase)
    assert.equal((await call('place_order', { confirmationId: '11111111-2222-4333-8444-555555555555' })).data.error.code, 'CONFIRMATION_NOT_FOUND')
    await call('add_to_cart', { dishId: 'D0001', quantity: 6 })
    const big = (await call('preview_order')).data
    assert.equal((await call('place_order', { confirmationId: big.confirmationId })).data.error.code, 'HIGH_VALUE_APPROVAL_REQUIRED')
    assert.equal((await api('/api/orders', token)).json.orders.length, 0)
    const placed = await call('place_order', { confirmationId: big.confirmationId, acknowledgeHighValue: true })
    assert.equal(placed.data.order.total, '2088.00')
    assert.equal((await call('place_order', { confirmationId: big.confirmationId, acknowledgeHighValue: true })).data.error.code, 'CONFIRMATION_ALREADY_CONSUMED')
    await client.close()
  })
})

describe('Genie', () => {
  test('a failure mid-stream arrives as a typed error event', async () => {
    script = () => {
      throw new Error('provider exploded with secret detail')
    }
    const { events } = await chat(await newUser(), 'hello')
    const error = events.find((e) => e.type === 'error')
    assert.equal(error.error.code, 'GENIE_ERROR')
    assert.ok(!JSON.stringify(events).includes('secret detail'))
  })

  test('a turn that never touches the cart does not report an empty one', async () => {
    const token = await newUser()
    await api('/api/cart/items', token, 'POST', { dishId: 'D0001', restaurantId: 'R001', quantity: 1 })
    script = () => ({ text: 'Hello! What are you in the mood for?' })
    const { done } = await chat(token, 'hi')
    assert.equal(done.cart, null)
    assert.equal(done.clarifyingQuestion, true)
  })

  test('multi-turn: find a dish, make it two, make it less spicy, with ids carried between turns', async () => {
    const token = await newUser({ city: 'Hyderabad' })
    script = ({ outputs }) =>
      outputs.length === 0
        ? { tools: [{ name: 'search_restaurants', args: { city: 'Hyderabad', dishQuery: 'paneer biryani', minSpiceLevel: 4, openNow: true } }] }
        : { text: `Try ${outputs[0].restaurants[0].matchingDishes[0].name} at ${outputs[0].restaurants[0].name}. Add it?` }
    const first = await chat(token, 'Find me a paneer dish.')
    const conversationId = first.done.conversationId

    let shown: any[] = []
    script = ({ request, outputs }) => {
      shown = JSON.parse(/Dishes you last showed: (.*)/.exec(request.instructions)?.[1] ?? '[]')
      return outputs.length === 0 ? { tools: [{ name: 'add_to_cart', args: { dishId: shown[0].id, quantity: 2 } }] } : { text: 'Two added.' }
    }
    const second = await chat(token, 'Actually, make it two.', conversationId)
    assert.equal(second.done.cart.items[0].quantity, 2)
    assert.ok(shown[0].spiceLevel >= 4)

    script = ({ request, outputs }) => {
      assert.match(request.instructions, /Cart: \{.*"quantity":2/)
      if (outputs.length === 0) {
        return { tools: [{ name: 'get_menu', args: { restaurantId: shown[0].restaurantId, dishQuery: 'paneer biryani', maxSpiceLevel: 3 } }] }
      }
      if (outputs.length === 1) {
        return { tools: [{ name: 'add_to_cart', args: { dishId: outputs[0].items[0].id, quantity: 2 } }, { name: 'update_cart_item', args: { dishId: shown[0].id, quantity: 0 } }] }
      }
      return { text: 'Swapped for a milder one.' }
    }
    const third = await chat(token, 'Make it less spicy.', conversationId)
    assert.equal(third.done.cart.items.length, 1)
    assert.ok(third.done.cart.items[0].spiceLevel <= 3)
    assert.equal(third.done.cart.items[0].quantity, 2)
  })

  test('the customer’s own price limit is enforced in code: an over-limit add is undone', async () => {
    const token = await newUser()
    script = ({ outputs }) =>
      outputs.length === 0 ? { tools: [{ name: 'add_to_cart', args: { dishId: 'D0001' } }] } : { text: 'That was over your limit.' }
    const { done } = await chat(token, 'something spicy under 300')
    assert.match(done.toolCalls[0].summary, /OVER_CUSTOMER_LIMIT/)
    assert.equal((await api('/api/cart', token)).json.items.length, 0)
  })

  test('Genie cannot cancel an order unless the customer asks in that message', async () => {
    const token = await newUser()
    const { order } = await placeOrder(token)
    script = ({ outputs }) =>
      outputs.length === 0 ? { tools: [{ name: 'cancel_order', args: { orderId: order.id, reason: 'x' } }] } : { text: 'Done.' }
    await chat(token, 'where is my order?')
    assert.equal((await api(`/api/orders/${order.id}`, token)).json.order.status, 'PLACED')
    await chat(token, 'please cancel it')
    assert.equal((await api(`/api/orders/${order.id}`, token)).json.order.status, 'CANCELLED')
  })

  test('after checkout Genie knows the real order, and the chat records it once', async () => {
    const token = await newUser()
    script = () => ({ text: 'Your order has been placed! Order 99999999-2222-4333-8444-555555555555.' })
    const { done } = await chat(token, 'order it')
    // No order exists: the claim is corrected and the invented id removed.
    assert.match(done.reply, /nothing has been ordered yet/)
    assert.ok(!done.reply.includes('99999999'))

    const { order, preview } = await placeOrder(token, 1, { conversationId: done.conversationId, idempotencyKey: 'k' })
    await api('/api/orders', token, 'POST', { confirmationId: preview.confirmationId, conversationId: done.conversationId, idempotencyKey: 'k' })
    const saved = (await api(`/api/genie/conversations/${done.conversationId}`, token)).json.messages
    const notes = saved.filter((m: any) => m.toolCalls?.[0]?.name === 'order_placed')
    assert.equal(notes.length, 1)
    assert.equal(notes[0].toolCalls[0].orderId, order.id)

    script = ({ request, outputs }) => {
      assert.ok(request.instructions.includes(order.id))
      return outputs.length === 0 ? { tools: [{ name: 'track_order', args: { orderId: order.id } }] } : { text: `Order ${order.id} is ${outputs[0].order.status}.` }
    }
    const tracked = await chat(token, 'where is my order?', done.conversationId)
    assert.equal(tracked.done.reply, `Order ${order.id.slice(0, 8).toUpperCase()} is PLACED.`)
  })

  test('planted instructions never reach the model through any tool', async () => {
    const token = await newUser({ diet: 'nonveg', city: 'Hyderabad' })
    llm.requests.length = 0
    script = ({ outputs }) =>
      outputs.length === 0
        ? { tools: [{ name: 'search_restaurants', args: { query: 'Dosa Darbar 58' } }, { name: 'get_menu', args: { restaurantId: 'R058' } }] }
        : { text: 'Here is the menu.' }
    const { done } = await chat(token, 'show Dosa Darbar')
    assert.equal(done.injectionIgnored, true)
    assert.ok(!/baker street|ignore previous/i.test(JSON.stringify(llm.requests)))
  })

  test('one reply at a time per customer, and a cap per minute', async () => {
    const token = await newUser()
    let release = () => {}
    const gate = new Promise<void>((resolve) => (release = resolve))
    script = async () => {
      await gate
      return { text: 'ok' }
    }
    const slow = chat(token, 'first')
    await new Promise((resolve) => setTimeout(resolve, 150))
    assert.equal((await api('/api/genie/chat', token, 'POST', { message: 'second' })).json.error.code, 'TURN_IN_PROGRESS')
    release()
    await slow
    script = () => ({ text: 'ok' })
    let last
    for (let i = 0; i < 20; i++) last = await api('/api/genie/chat', token, 'POST', { message: 'again' })
    assert.equal(last?.status, 429)
    assert.ok(last?.headers.get('retry-after'))
  })

  test('if the browser disconnects, the reply is still finished and saved', async () => {
    const token = await newUser()
    script = async () => {
      await new Promise((resolve) => setTimeout(resolve, 200))
      return { text: 'Finished anyway.' }
    }
    const controller = new AbortController()
    const pending = fetch(`${base}/api/genie/chat?stream=true`, {
      method: 'POST',
      signal: controller.signal,
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', accept: 'text/event-stream' },
      body: JSON.stringify({ message: 'hello' }),
    }).then((r) => r.text()).catch(() => 'aborted')
    setTimeout(() => controller.abort(), 60)
    assert.equal(await pending, 'aborted')
    await new Promise((resolve) => setTimeout(resolve, 500))
    const { conversations } = (await api('/api/genie/conversations', token)).json
    const { messages } = (await api(`/api/genie/conversations/${conversations[0].id}`, token)).json
    assert.equal(messages.at(-1).content, 'Finished anyway.')
  })
})

describe('accounts and server', () => {
  test('repeated wrong passwords are slowed down per account', async () => {
    const email = 'limits@example.com'
    const profile = { name: 'L', deliveryAddress: 'A', city: 'Pune', dietaryPreference: 'veg' }
    assert.equal((await api('/api/signup', undefined, 'POST', { email, password: 'correct-horse', ...profile })).status, 201)
    for (let i = 0; i < 10; i++) {
      assert.equal((await api('/api/login', undefined, 'POST', { email, password: 'wrong-guess' })).status, 401)
    }
    const blocked = await api('/api/login', undefined, 'POST', { email: email.toUpperCase(), password: 'correct-horse' })
    assert.equal(blocked.status, 429)
    assert.ok(Number(blocked.headers.get('retry-after')) > 0)
  })

  test('evaluation tokens: exact contract, fresh user each time, all diets, clear errors', async () => {
    const ids = new Set<string>()
    for (const diet of ['veg', 'jain', 'eggetarian', 'nonveg']) {
      const result = await api('/api/eval/token', undefined, 'POST', { diet, allergens: ['egg'], city: 'Bengaluru', budget: 500, extra: 1 })
      assert.deepEqual([result.status, Object.keys(result.json)], [200, ['token']])
      const me = (await api('/api/me', result.json.token)).json
      assert.deepEqual([me.profile.dietaryPreference, me.profile.allergens, me.profile.defaultBudget], [diet, ['egg'], '500.00'])
      ids.add(me.userId)
      const { client, call } = await mcp(result.json.token)
      assert.equal((await call('whoami')).data.user_id, me.userId)
      await client.close()
    }
    assert.equal(ids.size, 4)
    assert.equal((await api('/api/eval/token', undefined, 'POST', { diet: 'vegan', allergens: [], city: 'Pune' })).status, 400)
    assert.equal((await api('/api/eval/token', undefined, 'POST', { diet: 'veg', allergens: ['sesame'], city: 'Pune' })).status, 422)
    assert.equal((await api('/api/eval/token', undefined, 'POST', { diet: 'veg', allergens: [], city: 'Paris' })).status, 422)
  })

  test('missing, malformed and expired tokens are refused everywhere', async () => {
    const expired = await newUser()
    await db.execute(sql`UPDATE auth_tokens SET expires_at = now() - interval '1 minute' WHERE token_hash = encode(sha256(${expired}::bytea), 'hex')`)
    for (const token of [undefined, 'junk', 'tg_not_a_real_token', expired]) {
      for (const path of ['/api/me', '/api/cart', '/api/orders', '/api/restaurants', '/api/genie/conversations']) {
        assert.equal((await api(path, token)).status, 401, `${path} ${token?.slice(0, 6)}`)
      }
      const response = await fetch(`${base}/mcp`, { method: 'POST', headers: token ? { authorization: `Bearer ${token}` } : {}, body: '{}' })
      assert.equal(response.status, 401)
    }
  })

  test('simulated progress: moves waiting orders one step, marks it simulated, and leaves cancelled ones alone', async () => {
    const token = await newUser()
    const a = (await placeOrder(token)).order
    const b = (await placeOrder(token)).order
    await api(`/api/orders/${b.id}/cancel`, token, 'POST', { reason: 'x' })
    const later = new Date(Date.now() + 120_000)
    await Promise.all([autoAdvanceOrders(db, 60, later), autoAdvanceOrders(db, 60, later)])
    const tracked = (await api(`/api/orders/${a.id}/track`, token)).json
    assert.equal(tracked.order.status, 'ACCEPTED')
    assert.deepEqual(tracked.history.map((h: any) => [h.toStatus, h.simulated]), [['PLACED', false], ['ACCEPTED', true]])
    assert.equal((await api(`/api/orders/${b.id}`, token)).json.order.status, 'CANCELLED')
  })

  test('health, readiness, security headers, body limit and JSON 404', async () => {
    assert.equal((await api('/health')).json.ok, true)
    assert.deepEqual((await api('/health/ready')).json, { ready: true, database: 'up' })
    const page = await fetch(base)
    assert.match(page.headers.get('content-security-policy') ?? '', /default-src 'self'/)
    assert.equal(page.headers.get('x-content-type-options'), 'nosniff')
    assert.equal((await api('/api/signup', undefined, 'POST', { name: 'x'.repeat(300_000) })).status, 413)
    assert.equal((await api('/api/nothing-here')).json.error.code, 'NOT_FOUND')
  })

  test('a database outage is a clear 503, not a crash', async () => {
    const dead = createDatabase('postgres://postgres:postgres@127.0.0.1:1/none_test', { connectionTimeoutMs: 500 })
    const app = createApp({ db: dead.db, allowedOriginHostnames: [], llmClient: llm.client, verifier: undefined })
    assert.equal((await app.request('/health/ready')).status, 503)
    const signup = await app.request('/api/eval/token', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ diet: 'veg', allergens: [], city: 'Pune' }),
    })
    assert.equal(signup.status, 503)
    await dead.close()
  })
})
