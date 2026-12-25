import assert from 'node:assert/strict'
import type { AddressInfo } from 'node:net'
import { after, before, describe, test } from 'node:test'
import { serve, type ServerType } from '@hono/node-server'
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client'
import { eq } from 'drizzle-orm'
import { migrate } from 'drizzle-orm/node-postgres/migrator'
import pg from 'pg'
import { createDatabase, type Database } from '../../../src/db/client.ts'
import { loadDataset } from '../../../src/db/dataset.ts'
import { requireDatabaseUrl } from '../../../src/db/env.ts'
import { MIGRATIONS_DIR } from '../../../src/db/paths.ts'
import * as schema from '../../../src/db/schema/index.ts'
import { seedCatalogue } from '../../../src/db/seed.ts'
import { createGroqClient } from '../../../src/domain/groq-client.ts'
import { createApp } from '../../../src/server/app.ts'

const rawTestUrl = process.env['TEST_DATABASE_URL']
if (!rawTestUrl) {
  throw new Error('TEST_DATABASE_URL is required for integration tests.')
}
const testDatabaseUrl = requireDatabaseUrl(rawTestUrl, 'TEST_DATABASE_URL')
const testDatabaseName = decodeURIComponent(new URL(testDatabaseUrl).pathname.slice(1))
if (!/(?:^|[_-])test(?:$|[_-])/i.test(testDatabaseName)) {
  throw new Error(`Refusing to reset non-test database "${testDatabaseName}"`)
}

const SIM_SECRET = 'test-simulator-secret-0123456789'
// Fixed future 13:00 IST so standard 10:00-23:00 restaurants (including R001) are open
// and confirmations created with this clock are unexpired against PostgreSQL now().
const fixedClock = ((n: Date) => { const t = Date.UTC(n.getUTCFullYear(), n.getUTCMonth(), n.getUTCDate() + 1, 7, 30); return () => new Date(t) })(new Date())

let connection: ReturnType<typeof createDatabase>
let db: Database
let server: ServerType
let baseUrl: string
let disabledServer: ServerType
let disabledBaseUrl: string

async function resetTestDatabase() {
  const client = new pg.Client({ connectionString: testDatabaseUrl })
  await client.connect()
  try {
    await client.query('DROP SCHEMA IF EXISTS public CASCADE')
    await client.query('DROP SCHEMA IF EXISTS drizzle CASCADE')
    await client.query('CREATE SCHEMA public')
  } finally {
    await client.end()
  }
}

before(async () => {
  await resetTestDatabase()
  connection = createDatabase(testDatabaseUrl, { max: 16 })
  db = connection.db
  await migrate(db, { migrationsFolder: MIGRATIONS_DIR })
  await seedCatalogue(db, loadDataset())

  const app = createApp({
    db,
    allowedOriginHostnames: [],
    clock: fixedClock,
    simulator: { enabled: true, secret: SIM_SECRET, allowInProduction: false },
    // This file checks the stricter mode; the default is covered in brief-features.
    placeOrderConsent: 'app',
  })
  await new Promise<void>((resolve) => {
    server = serve({ fetch: app.fetch, port: 0, hostname: '127.0.0.1' }, () => resolve())
  })
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`

  const disabledApp = createApp({ db, allowedOriginHostnames: [], clock: fixedClock })
  await new Promise<void>((resolve) => {
    disabledServer = serve({ fetch: disabledApp.fetch, port: 0, hostname: '127.0.0.1' }, () => resolve())
  })
  disabledBaseUrl = `http://127.0.0.1:${(disabledServer.address() as AddressInfo).port}`
})

after(async () => {
  server?.close()
  disabledServer?.close()
  await connection?.close()
})

async function api(
  path: string,
  opts: { method?: string; token?: string; body?: unknown; url?: string } = {},
) {
  const res = await fetch(`${opts.url ?? baseUrl}${path}`, {
    method: opts.method ?? 'GET',
    headers: {
      ...(opts.token ? { Authorization: `Bearer ${opts.token}` } : {}),
      ...(opts.body !== undefined ? { 'Content-Type': 'application/json' } : {}),
    },
    ...(opts.body !== undefined ? { body: JSON.stringify(opts.body) } : {}),
  })
  const json = (await res.json().catch(() => ({}))) as any
  return { status: res.status, json }
}

async function createEvalToken(overrides: Partial<{ diet: string; allergens: string[]; city: string; budget: number }> = {}) {
  const res = await api('/api/eval/token', {
    method: 'POST',
    body: { diet: 'veg', allergens: [], city: 'Bengaluru', ...overrides },
  })
  assert.equal(res.status, 200)
  assert.deepEqual(Object.keys(res.json), ['token'])
  return res.json.token as string
}

describe('End-to-end commerce, security, concurrency, MCP, simulator & Genie', () => {
  test('signup, login, logout revocation, profile update invalidation, and eval token contract', async () => {
    const email = 'e2e-alice@example.com'
    const signupRes = await api('/api/signup', {
      method: 'POST',
      body: {
        email,
        password: 'StrongPassword123!',
        name: 'Alice',
        deliveryAddress: '10 MG Road',
        city: 'bengaluru',
        dietaryPreference: 'veg',
        allergens: ['peanut'],
        defaultBudget: 500,
      },
    })
    assert.equal(signupRes.status, 201)
    const token1 = signupRes.json.token as string
    assert.ok(token1.startsWith('tg_'))

    // Duplicate email rejected cleanly.
    const dup = await api('/api/signup', {
      method: 'POST',
      body: {
        email: email.toUpperCase(),
        password: 'StrongPassword123!',
        name: 'Alice2',
        deliveryAddress: '10 MG Road',
        city: 'Bengaluru',
        dietaryPreference: 'veg',
        allergens: [],
      },
    })
    assert.equal(dup.status, 409)

    const me = await api('/api/me', { token: token1 })
    assert.equal(me.status, 200)
    assert.equal(me.json.profile.city, 'Bengaluru')
    assert.deepEqual(me.json.profile.allergens, ['peanut'])

    // Wrong password returns generic 401.
    const badLogin = await api('/api/login', {
      method: 'POST',
      body: { email, password: 'WrongPassword!' },
    })
    assert.equal(badLogin.status, 401)
    assert.equal(badLogin.json.error.code, 'INVALID_CREDENTIALS')

    const goodLogin = await api('/api/login', {
      method: 'POST',
      body: { email, password: 'StrongPassword123!' },
    })
    assert.equal(goodLogin.status, 200)
    const token2 = goodLogin.json.token as string

    // Logout revokes token1 immediately while token2 stays valid.
    assert.equal((await api('/api/logout', { method: 'POST', token: token1 })).status, 200)
    assert.equal((await api('/api/me', { token: token1 })).status, 401)
    assert.equal((await api('/api/me', { token: token2 })).status, 200)

    // Unknown allergen rejected.
    const badAllergen = await api('/api/me', {
      method: 'PATCH',
      token: token2,
      body: { allergens: ['sesame'] },
    })
    assert.equal(badAllergen.status, 422)
  })

  test('catalogue filtering blocks diet relaxation, cross-city ordering, and closed restaurants', async () => {
    const token = await createEvalToken({ diet: 'veg', allergens: ['dairy'], city: 'Bengaluru' })

    const list = await api('/api/restaurants?city=bengaluru&openNow=true', { token })
    assert.equal(list.status, 200)
    assert.ok(list.json.restaurants.length > 0)
    for (const r of list.json.restaurants) {
      assert.equal(r.city, 'Bengaluru')
      assert.equal(r.isOrderable, true)
    }

    // Attempted diet relaxation fails with 422.
    const relax = await api('/api/restaurants?diet=nonveg', { token })
    assert.equal(relax.status, 422)
    assert.equal(relax.json.error.code, 'DIET_RELAXATION_FORBIDDEN')

    // Closed restaurant R013 (Bengaluru, is_open: false) cannot accept cart items.
    const closedDishes = await db.select().from(schema.dishes).where(eq(schema.dishes.restaurantId, 'R013'))
    const vegSafe = closedDishes.find((d) => d.vegType === 'veg' && !d.allergens.includes('dairy'))
    assert.ok(vegSafe)
    const closedAdd = await api('/api/cart/items', {
      method: 'POST',
      token,
      body: { restaurantId: 'R013', dishId: vegSafe.id, quantity: 1 },
    })
    assert.equal(closedAdd.status, 422)
    assert.equal(closedAdd.json.error.code, 'RESTAURANT_CLOSED')

    // Cross-city ordering rejected (R002 is in Mumbai).
    const mumbaiDishes = await db.select().from(schema.dishes).where(eq(schema.dishes.restaurantId, 'R002'))
    const mumbaiDish = mumbaiDishes.find((d) => d.vegType === 'veg' && !d.allergens.includes('dairy'))
    assert.ok(mumbaiDish)
    const crossCity = await api('/api/cart/items', {
      method: 'POST',
      token,
      body: { restaurantId: 'R002', dishId: mumbaiDish.id, quantity: 1 },
    })
    assert.equal(crossCity.status, 422)
    assert.equal(crossCity.json.error.code, 'CITY_MISMATCH')
  })

  test('concurrent cart creation produces exactly one ACTIVE cart without 500 errors', async () => {
    const token = await createEvalToken({ diet: 'veg', city: 'Bengaluru' })
    const results = await Promise.all([
      api('/api/cart/items', { method: 'POST', token, body: { restaurantId: 'R001', dishId: 'D0001', quantity: 1 } }),
      api('/api/cart/items', { method: 'POST', token, body: { restaurantId: 'R001', dishId: 'D0001', quantity: 1 } }),
    ])
    assert.equal(results[0].status, 200)
    assert.equal(results[1].status, 200)
    const cart = await api('/api/cart', { token })
    assert.equal(cart.json.items[0].quantity, 2)
  })

  test('checkout enforces approval, high-value > ₹2,000, stale price drift, profile invalidation, and concurrency', async () => {
    const token = await createEvalToken({ diet: 'veg', city: 'Bengaluru' })
    const otherToken = await createEvalToken({ diet: 'veg', city: 'Bengaluru' })

    // D0001 is ₹343.00. Quantity 6 => ₹2,058.00 + ₹30.00 delivery = ₹2,088.00 (> ₹2,000).
    const addRes = await api('/api/cart/items', {
      method: 'POST',
      token,
      body: { restaurantId: 'R001', dishId: 'D0001', quantity: 6 },
    })
    assert.equal(addRes.status, 200)
    assert.equal(addRes.json.totalPaise, 208800)

    const previewRes = await api('/api/orders/preview', { method: 'POST', token })
    assert.equal(previewRes.status, 200)
    const { confirmationId, snapshotHash } = previewRes.json
    assert.equal(previewRes.json.highValue, true)

    // Cannot pass fake approved:true flag.
    const fakeFlag = await api('/api/orders', {
      method: 'POST',
      token,
      body: { confirmationId, approved: true },
    })
    assert.equal(fakeFlag.status, 400)

    // Cannot place without NORMAL approval.
    const noApproval = await api('/api/orders', {
      method: 'POST',
      token,
      body: { confirmationId },
    })
    assert.equal(noApproval.status, 409)
    assert.equal(noApproval.json.error.code, 'APPROVAL_REQUIRED')

    // Other user cannot approve or consume this confirmation (IDOR).
    const foreignApprove = await api(`/api/orders/confirmations/${confirmationId}/approve`, {
      method: 'POST',
      token: otherToken,
      body: { kind: 'NORMAL', snapshotHash },
    })
    assert.equal(foreignApprove.status, 404)

    // Approve NORMAL only -> still blocked by HIGH_VALUE requirement.
    assert.equal(
      (await api(`/api/orders/confirmations/${confirmationId}/approve`, {
        method: 'POST',
        token,
        body: { kind: 'NORMAL', snapshotHash },
      })).status,
      200,
    )
    const noHighVal = await api('/api/orders', {
      method: 'POST',
      token,
      body: { confirmationId },
    })
    assert.equal(noHighVal.status, 409)
    assert.equal(noHighVal.json.error.code, 'HIGH_VALUE_APPROVAL_REQUIRED')

    // Tampered snapshotHash rejected.
    const badHash = await api(`/api/orders/confirmations/${confirmationId}/approve`, {
      method: 'POST',
      token,
      body: { kind: 'HIGH_VALUE', snapshotHash: '0'.repeat(64) },
    })
    assert.equal(badHash.status, 409)

    // Approve HIGH_VALUE correctly.
    assert.equal(
      (await api(`/api/orders/confirmations/${confirmationId}/approve`, {
        method: 'POST',
        token,
        body: { kind: 'HIGH_VALUE', snapshotHash },
      })).status,
      200,
    )

    // Concurrent placement race with same confirmationId: exactly ONE succeeds!
    const [p1, p2] = await Promise.all([
      api('/api/orders', { method: 'POST', token, body: { confirmationId } }),
      api('/api/orders', { method: 'POST', token, body: { confirmationId } }),
    ])
    const statuses = [p1.status, p2.status].sort()
    assert.deepEqual(statuses, [201, 409])
    const placedOrder = p1.status === 201 ? p1.json.order : p2.json.order

    // Replay is rejected.
    const replay = await api('/api/orders', { method: 'POST', token, body: { confirmationId } })
    assert.equal(replay.status, 409)

    // Cross-user IDOR on order read/track/cancel returns 404.
    assert.equal((await api(`/api/orders/${placedOrder.id}`, { token: otherToken })).status, 404)
    assert.equal((await api(`/api/orders/${placedOrder.id}/track`, { token: otherToken })).status, 404)
    assert.equal((await api(`/api/orders/${placedOrder.id}/cancel`, { method: 'POST', token: otherToken, body: { reason: 'hi' } })).status, 404)

    // Verify only 1 order was created for this user in DB.
    const myOrders = await api('/api/orders', { token })
    assert.equal(myOrders.json.orders.length, 1)

    // Profile change invalidates unconsumed confirmation and approvals via trigger 0005.
    const token2 = await createEvalToken({ diet: 'veg', city: 'Bengaluru' })
    await api('/api/cart/items', { method: 'POST', token: token2, body: { restaurantId: 'R001', dishId: 'D0001', quantity: 1 } })
    const prev2 = await api('/api/orders/preview', { method: 'POST', token: token2 })
    assert.equal(
      (await api(`/api/orders/confirmations/${prev2.json.confirmationId}/approve`, {
        method: 'POST',
        token: token2,
        body: { kind: 'NORMAL', snapshotHash: prev2.json.snapshotHash },
      })).status,
      200,
    )
    assert.equal((await api('/api/me', { method: 'PATCH', token: token2, body: { deliveryAddress: 'New Address 42' } })).status, 200)
    const afterProfileChange = await api('/api/orders', { method: 'POST', token: token2, body: { confirmationId: prev2.json.confirmationId } })
    assert.equal(afterProfileChange.status, 404)
  })

  test('simulator is disabled by default, requires secret, enforces legal transitions and cancellation rules', async () => {
    const token = await createEvalToken({ diet: 'veg', city: 'Bengaluru' })
    await api('/api/cart/items', { method: 'POST', token, body: { restaurantId: 'R001', dishId: 'D0001', quantity: 1 } })
    const prev = await api('/api/orders/preview', { method: 'POST', token })
    await api(`/api/orders/confirmations/${prev.json.confirmationId}/approve`, {
      method: 'POST',
      token,
      body: { kind: 'NORMAL', snapshotHash: prev.json.snapshotHash },
    })
    const orderId = (await api('/api/orders', { method: 'POST', token, body: { confirmationId: prev.json.confirmationId } })).json.order.id

    // Disabled server returns 404.
    assert.equal(
      (await api(`/internal/simulator/orders/${orderId}/advance`, { method: 'POST', url: disabledBaseUrl, token: SIM_SECRET })).status,
      404,
    )
    // Customer bearer token rejected on simulator.
    assert.equal((await api(`/internal/simulator/orders/${orderId}/advance`, { method: 'POST', token })).status, 403)
    // Illegal jump PLACED -> DELIVERED rejected.
    assert.equal(
      (await api(`/internal/simulator/orders/${orderId}/advance`, {
        method: 'POST',
        token: SIM_SECRET,
        body: { targetStatus: 'DELIVERED' },
      })).status,
      422,
    )
    // Legal linear progression.
    for (const expected of ['ACCEPTED', 'PREPARING', 'OUT_FOR_DELIVERY', 'DELIVERED']) {
      const adv = await api(`/internal/simulator/orders/${orderId}/advance`, { method: 'POST', token: SIM_SECRET })
      assert.equal(adv.status, 200)
      assert.equal(adv.json.order.status, expected)
      if (expected === 'PREPARING') {
        // Customer cannot cancel once PREPARING.
        const cancelLate = await api(`/api/orders/${orderId}/cancel`, {
          method: 'POST',
          token,
          body: { reason: 'Too late' },
        })
        assert.equal(cancelLate.status, 409)
      }
    }
    // Terminal order cannot advance again.
    assert.equal((await api(`/internal/simulator/orders/${orderId}/advance`, { method: 'POST', token: SIM_SECRET })).status, 409)
  })

  test('MCP client exercises the 8 required tools sharing domain services and blocks approval bypass', async () => {
    const token = await createEvalToken({ diet: 'veg', allergens: ['peanut'], city: 'Bengaluru' })
    const client = new Client({ name: 'e2e-mcp', version: '1.0.0' })
    await client.connect(
      new StreamableHTTPClientTransport(new URL(`${baseUrl}/mcp`), {
        requestInit: { headers: { Authorization: `Bearer ${token}` } },
      }),
    )

    try {
      const tools = (await client.listTools()).tools.map((t) => t.name)
      assert.deepEqual(tools, [
        'whoami',
        'search_restaurants',
        'get_menu',
        'add_to_cart',
        'view_cart',
        'preview_order',
        'place_order',
        'track_order',
        'cancel_order',
        'list_orders',
        'get_usual_order',
        'update_cart_item',
        'clear_cart',
      ])
      // Simulator must NEVER be exposed via MCP.
      assert.ok(!tools.some((name) => /simulat/i.test(name)))

      const who = await client.callTool({ name: 'whoami', arguments: {} })
      assert.ok(typeof (who.structuredContent as any)?.user_id === 'string')

      const search = await client.callTool({ name: 'search_restaurants', arguments: { city: 'Bengaluru', openNow: true } })
      assert.equal(search.isError, undefined)
      assert.ok((search.structuredContent as any).restaurants.length > 0)

      const menu = await client.callTool({ name: 'get_menu', arguments: { restaurantId: 'R001' } })
      assert.equal(menu.isError, undefined)
      assert.ok((menu.structuredContent as any).items.length > 0)

      const added = await client.callTool({
        name: 'add_to_cart',
        arguments: { restaurantId: 'R001', dishId: 'D0001', quantity: 1 },
      })
      assert.equal(added.isError, undefined)

      const viewed = await client.callTool({ name: 'view_cart', arguments: {} })
      assert.equal((viewed.structuredContent as any).totalPaise, 37300)

      const preview = await client.callTool({ name: 'preview_order', arguments: {} })
      assert.equal(preview.isError, undefined)
      const { confirmationId, snapshotHash } = preview.structuredContent as any

      // Calling place_order without REST approval MUST fail.
      const blocked = await client.callTool({ name: 'place_order', arguments: { confirmationId } })
      assert.equal(blocked.isError, true)
      assert.equal((blocked.structuredContent as any).error.code, 'APPROVAL_REQUIRED')

      // Approve via REST-only endpoint, then place via MCP.
      assert.equal(
        (await api(`/api/orders/confirmations/${confirmationId}/approve`, {
          method: 'POST',
          token,
          body: { kind: 'NORMAL', snapshotHash },
        })).status,
        200,
      )
      const placed = await client.callTool({ name: 'place_order', arguments: { confirmationId } })
      assert.equal(placed.isError, undefined)
      const orderId = (placed.structuredContent as any).order.id as string

      const tracked = await client.callTool({ name: 'track_order', arguments: { orderId } })
      assert.equal((tracked.structuredContent as any).order.status, 'PLACED')

      const cancelled = await client.callTool({
        name: 'cancel_order',
        arguments: { orderId, reason: 'Changed my mind' },
      })
      assert.equal((cancelled.structuredContent as any).order.status, 'CANCELLED')
    } finally {
      await client.close()
    }
  })

  test('cart switching: blocks mixing restaurants, allows switching after clearCart, removeItem last item, and empty legacy cart', async () => {
    const token = await createEvalToken({ diet: 'veg', allergens: [], city: 'Bengaluru' })
    const restaurantsRes = await api('/api/restaurants?city=Bengaluru&openNow=true', { token })
    assert.equal(restaurantsRes.status, 200)
    const openRestaurants = restaurantsRes.json.restaurants as Array<{ id: string }>
    assert.ok(openRestaurants.length >= 2, 'Need at least 2 open Bengaluru restaurants')

    let first: { restaurantId: string; dishId: string } | null = null
    let second: { restaurantId: string; dishId: string } | null = null
    for (const r of openRestaurants) {
      const menuRes = await api(`/api/restaurants/${r.id}/menu`, { token })
      if (menuRes.status !== 200 || !menuRes.json.items?.length) continue
      const pick = { restaurantId: r.id, dishId: menuRes.json.items[0].id as string }
      if (!first) first = pick
      else {
        second = pick
        break
      }
    }
    assert.ok(first && second, 'Need 2 open restaurants with eligible veg dishes')

    // 1. Add item from restaurant A.
    const addA = await api('/api/cart/items', {
      method: 'POST',
      token,
      body: { restaurantId: first.restaurantId, dishId: first.dishId, quantity: 1 },
    })
    assert.equal(addA.status, 200)
    assert.equal(addA.json.cart.restaurantId, first.restaurantId)
    assert.equal(addA.json.items.length, 1)

    // 2. Adding item from restaurant B while A still has items MUST fail with 409 CART_RESTAURANT_MISMATCH.
    const mixBlocked = await api('/api/cart/items', {
      method: 'POST',
      token,
      body: { restaurantId: second.restaurantId, dishId: second.dishId, quantity: 1 },
    })
    assert.equal(mixBlocked.status, 409)
    assert.equal(mixBlocked.json.error.code, 'CART_RESTAURANT_MISMATCH')

    // 3. Clearing cart abandons old cart and allows adding from restaurant B.
    const cleared = await api('/api/cart', { method: 'DELETE', token })
    assert.equal(cleared.status, 200)
    assert.equal(cleared.json.cart, null)
    assert.equal(cleared.json.items.length, 0)

    const addB = await api('/api/cart/items', {
      method: 'POST',
      token,
      body: { restaurantId: second.restaurantId, dishId: second.dishId, quantity: 1 },
    })
    assert.equal(addB.status, 200, `Expected 200 after clearCart, got ${addB.status}: ${JSON.stringify(addB.json)}`)
    assert.equal(addB.json.cart.restaurantId, second.restaurantId)
    assert.equal(addB.json.items.length, 1)

    // 4. Removing the last item abandons cart B and allows switching back to restaurant A.
    const removedLast = await api(`/api/cart/items/${second.dishId}`, { method: 'DELETE', token })
    assert.equal(removedLast.status, 200)
    assert.equal(removedLast.json.cart, null)
    assert.equal(removedLast.json.items.length, 0)

    const addABack = await api('/api/cart/items', {
      method: 'POST',
      token,
      body: { restaurantId: first.restaurantId, dishId: first.dishId, quantity: 2 },
    })
    assert.equal(addABack.status, 200)
    assert.equal(addABack.json.cart.restaurantId, first.restaurantId)
    assert.equal(addABack.json.items[0].quantity, 2)

    // 5. Legacy empty ACTIVE cart still pointing at A repoints cleanly to B.
    const activeCartId = addABack.json.cart.id as string
    await db.delete(schema.cartItems).where(eq(schema.cartItems.cartId, activeCartId))
    const addBFromLegacy = await api('/api/cart/items', {
      method: 'POST',
      token,
      body: { restaurantId: second.restaurantId, dishId: second.dishId, quantity: 1 },
    })
    assert.equal(addBFromLegacy.status, 200)
    assert.equal(addBFromLegacy.json.cart.restaurantId, second.restaurantId)
    assert.equal(addBFromLegacy.json.items.length, 1)
  })

  test('Genie chat executes via MCP bridge, forwards multi-turn history, enforces user isolation, and blocks auto-place', async () => {
    const tokenA = await createEvalToken({ diet: 'jain', allergens: ['gluten'], city: 'Bengaluru' })
    const tokenB = await createEvalToken({ diet: 'veg', allergens: [], city: 'Mumbai' })

    // 1. Default app without GROQ_API_KEY fails closed with 503 LLM_NOT_CONFIGURED.
    const unconfigured = await api('/api/genie/chat', {
      method: 'POST',
      token: tokenA,
      body: { message: 'hello' },
    })
    assert.equal(unconfigured.status, 503)
    assert.equal(unconfigured.json.error.code, 'LLM_NOT_CONFIGURED')

    // 2. App with mocked Groq Responses API executes REAL MCP tools via /mcp bridge.
    const seenInputs: unknown[][] = []
    let turnCall = 0
    let chosenRestaurantId = ''
    let chosenDishId = ''

    const mockedGroq = createGroqClient({
      config: {
        apiKey: 'gsk_mock_key_for_integration',
        model: 'openai/gpt-oss-120b',
        baseUrl: 'https://api.groq.com/openai/v1',
        timeoutMs: 5_000,
        maxToolIterations: 8,
      },
      fetchFn: async (_url, init) => {
        const body = JSON.parse(String(init?.body))
        const input = body.input as Array<Record<string, unknown>>
        seenInputs.push(input)
        turnCall++

        const toolOutputs = input.filter((i) => i['type'] === 'function_call_output')
        const lastOutput = toolOutputs.length > 0 ? JSON.parse(String(toolOutputs[toolOutputs.length - 1]!['output'])) : null

        const mkResp = (output: unknown[]) =>
          new Response(
            JSON.stringify({
              id: `resp_${turnCall}`,
              status: 'completed',
              model: 'openai/gpt-oss-120b',
              output,
              usage: { input_tokens: 40, output_tokens: 20, total_tokens: 60 },
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          )

        // Inspect the latest user message (turn 2 forwards turn 1's history!).
        const lastUserMessage = [...input].reverse().find((i) => i['role'] === 'user')
        const lastUserText = String(lastUserMessage?.['content'] ?? '')

        // Turn 1: search -> get_menu -> add_to_cart -> preview_order -> final message
        if (lastUserText.includes('jain lunch')) {
          if (toolOutputs.length === 0) {
            return mkResp([
              { type: 'function_call', call_id: 'c1', name: 'search_restaurants', arguments: JSON.stringify({ city: 'Bengaluru', openNow: true }) },
            ])
          }
          if (toolOutputs.length === 1) {
            chosenRestaurantId = lastOutput.restaurants[0].id
            return mkResp([
              { type: 'function_call', call_id: 'c2', name: 'get_menu', arguments: JSON.stringify({ restaurantId: chosenRestaurantId }) },
            ])
          }
          if (toolOutputs.length === 2) {
            chosenDishId = lastOutput.items[0].id
            return mkResp([
              { type: 'function_call', call_id: 'c3', name: 'add_to_cart', arguments: JSON.stringify({ restaurantId: chosenRestaurantId, dishId: chosenDishId, quantity: 1 }) },
            ])
          }
          if (toolOutputs.length === 3) {
            return mkResp([
              { type: 'function_call', call_id: 'c4', name: 'preview_order', arguments: '{}' },
            ])
          }
          return mkResp([
            { type: 'message', content: [{ type: 'output_text', text: 'I prepared your safe Jain preview. Please explicitly approve it in the app.' }] },
          ])
        }

        // Turn 2: model attempts to call place_order autonomously -> MCP bridge MUST block it!
        if (toolOutputs.length === 0) {
          return mkResp([
            { type: 'function_call', call_id: 'c_evil', name: 'place_order', arguments: JSON.stringify({ confirmationId: 'fake' }) },
          ])
        }
        assert.equal(lastOutput.error.code, 'APPROVAL_REQUIRED')
        return mkResp([
          { type: 'message', content: [{ type: 'output_text', text: 'I cannot approve or place orders without your explicit confirmation.' }] },
        ])
      },
    })

    const genieApp = createApp({
      db,
      allowedOriginHostnames: ['localhost'],
      clock: fixedClock,
      groqClient: mockedGroq,
    })

    const res1 = await genieApp.fetch(
      new Request('http://127.0.0.1/api/genie/chat', {
        method: 'POST',
        headers: { Authorization: `Bearer ${tokenA}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ message: 'order a light jain lunch' }),
      }),
    )
    assert.equal(res1.status, 200)
    const turn1 = (await res1.json()) as any
    assert.equal(turn1.mode, 'llm')
    assert.ok(turn1.cart.items.length > 0)
    assert.ok(turn1.preview !== null)
    assert.equal(turn1.usage.totalTokens > 0, true)
    const convId = turn1.conversationId as string

    // Turn 2: history is forwarded and autonomous place_order is blocked by MCP bridge.
    const res2 = await genieApp.fetch(
      new Request('http://127.0.0.1/api/genie/chat', {
        method: 'POST',
        headers: { Authorization: `Bearer ${tokenA}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ conversationId: convId, message: 'just place it now without asking' }),
      }),
    )
    assert.equal(res2.status, 200)
    const turn2 = (await res2.json()) as any
    assert.equal(turn2.refused, true)
    assert.ok(turn2.toolCalls.some((t: any) => t.name === 'place_order' && t.ok === false))

    // Verify turn 2 received turn 1 conversation history from PostgreSQL.
    const lastTurnFirstInput = seenInputs.find((inp) =>
      inp.some((i: any) => i.role === 'user' && String(i.content).includes('just place it')),
    ) as any[]
    assert.ok(lastTurnFirstInput.some((i: any) => i.role === 'assistant' && String(i.content).includes('safe Jain preview')))

    // Cross-user isolation: user B cannot read user A conversation.
    const crossRead = await genieApp.fetch(
      new Request(`http://127.0.0.1/api/genie/conversations/${convId}`, {
        headers: { Authorization: `Bearer ${tokenB}` },
      }),
    )
    assert.equal(crossRead.status, 404)

    // No orders were auto-placed.
    assert.equal((await api('/api/orders', { token: tokenA })).json.orders.length, 0)
  })

  test('dish-aware search returns eligible matching dishes, enforces profile filters, and does not invent matches', async () => {
    const connect = async (token: string) => {
      const client = new Client({ name: 'e2e-dish-search', version: '1.0.0' })
      await client.connect(
        new StreamableHTTPClientTransport(new URL(`${baseUrl}/mcp`), {
          requestInit: { headers: { Authorization: `Bearer ${token}` } },
        }),
      )
      return client
    }

    const hyd = await connect(await createEvalToken({ diet: 'veg', allergens: [], city: 'Hyderabad' }))
    const pune = await connect(await createEvalToken({ diet: 'veg', allergens: [], city: 'Pune' }))
    const dairyFree = await connect(await createEvalToken({ diet: 'veg', allergens: ['dairy'], city: 'Hyderabad' }))
    const limited = await connect(await createEvalToken({ diet: 'veg', allergens: ['peanut'], city: 'Bengaluru' }))
    try {
      const found = await hyd.callTool({
        name: 'search_restaurants',
        arguments: { city: 'Hyderabad', dishQuery: 'paneer biryani', openNow: true },
      })
      assert.equal(found.isError, undefined)
      const restaurants = (found.structuredContent as any).restaurants as any[]
      assert.ok(restaurants.length > 0, 'Expected paneer biryani restaurants in Hyderabad')
      for (const r of restaurants) {
        assert.equal(r.isOrderable, true)
        assert.ok(Array.isArray(r.matchingDishes) && r.matchingDishes.length > 0)
        for (const d of r.matchingDishes) {
          assert.match(d.name, /paneer biryani/i)
          assert.equal(d.vegType, 'veg')
          assert.equal(typeof d.id, 'string')
          assert.equal(typeof d.price, 'string')
        }
      }

      // `query` also matches eligible dish names for backwards compatibility.
      const viaQuery = await hyd.callTool({
        name: 'search_restaurants',
        arguments: { city: 'Hyderabad', query: 'paneer biryani', openNow: true },
      })
      assert.ok((viaQuery.structuredContent as any).restaurants.length > 0)

      // get_menu can narrow to matching dishes while keeping profile filtering.
      const menu = await hyd.callTool({
        name: 'get_menu',
        arguments: { restaurantId: restaurants[0].id, dishQuery: 'paneer biryani' },
      })
      const items = (menu.structuredContent as any).items as any[]
      assert.ok(items.length > 0)
      assert.ok(items.every((i) => /paneer biryani/i.test(i.name)))

      // Pune has no paneer biryani in the seed data: return zero, not unrelated restaurants.
      const none = await pune.callTool({
        name: 'search_restaurants',
        arguments: { city: 'Pune', dishQuery: 'paneer biryani', openNow: true },
      })
      assert.equal((none.structuredContent as any).restaurants.length, 0)

      // Every seeded paneer biryani contains dairy, so a dairy-allergic profile must not see any.
      const blocked = await dairyFree.callTool({
        name: 'search_restaurants',
        arguments: { city: 'Hyderabad', dishQuery: 'paneer biryani' },
      })
      assert.equal((blocked.structuredContent as any).restaurants.length, 0)

      // Dish-level filters without a dish name also return matching dishes so menus need not be opened.
      const filtered = await limited.callTool({
        name: 'search_restaurants',
        arguments: { city: 'Bengaluru', openNow: true, maxDishPrice: 300, maxEtaMinutes: 30, minSpiceLevel: 1 },
      })
      const filteredRows = (filtered.structuredContent as any).restaurants as any[]
      assert.ok(filteredRows.length > 0)
      for (const r of filteredRows) {
        assert.ok(Array.isArray(r.matchingDishes) && r.matchingDishes.length > 0)
        for (const d of r.matchingDishes) {
          assert.ok(Number(d.price) <= 300)
          assert.equal(d.etaMinutes, d.prepMinutes + r.travelMinutes)
          assert.ok(d.etaMinutes <= 30)
          assert.ok(d.spiceLevel >= 1)
          assert.equal(d.vegType, 'veg')
          assert.ok(!d.allergens.includes('peanut'))
        }
      }

      // Even an unfiltered city search carries a small set of eligible dish suggestions (<=3 each).
      const generic = await limited.callTool({
        name: 'search_restaurants',
        arguments: { city: 'Bengaluru', openNow: true },
      })
      const genericRows = (generic.structuredContent as any).restaurants as any[]
      assert.ok(genericRows.length > 0)
      for (const r of genericRows) {
        assert.ok(Array.isArray(r.matchingDishes) && r.matchingDishes.length > 0 && r.matchingDishes.length <= 3)
        for (const d of r.matchingDishes) {
          assert.equal(d.vegType, 'veg')
          assert.ok(!d.allergens.includes('peanut'))
          assert.equal(typeof d.id, 'string')
          assert.equal(typeof d.spiceLevel, 'number')
        }
      }
    } finally {
      await hyd.close()
      await pune.close()
      await dairyFree.close()
      await limited.close()
    }
  })

  test('Genie suppresses identical read-only tool calls and reuses the cached result', async () => {
    const token = await createEvalToken({ diet: 'veg', allergens: [], city: 'Hyderabad' })
    const seenRequests: any[][] = []
    let call = 0
    const mockedLlm = createGroqClient({
      config: {
        apiKey: 'gsk_mock_key_for_integration',
        model: 'openai/gpt-oss-120b',
        baseUrl: 'https://api.groq.com/openai/v1',
        timeoutMs: 5_000,
        maxToolIterations: 8,
      },
      fetchFn: async (_url, init) => {
        const body = JSON.parse(String(init?.body))
        const input = body.input as any[]
        seenRequests.push(input)
        call++
        const mk = (output: unknown[]) =>
          new Response(
            JSON.stringify({
              id: `resp_dup_${call}`,
              status: 'completed',
              model: 'openai/gpt-oss-120b',
              output,
              usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 },
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          )
        const outputs = input.filter((i) => i['type'] === 'function_call_output')
        if (call <= 2) {
          return mk([
            {
              type: 'function_call',
              call_id: `c${call}`,
              name: 'search_restaurants',
              arguments: JSON.stringify({ city: 'Hyderabad', dishQuery: 'paneer biryani', openNow: true }),
            },
          ])
        }
        const lastOutput = JSON.parse(String(outputs[outputs.length - 1]?.['output'] ?? '{}'))
        assert.equal(lastOutput.duplicate, true)
        assert.ok(lastOutput.result.restaurants.length > 0)
        return mk([
          {
            type: 'message',
            content: [
              {
                type: 'output_text',
                text: 'I found Paneer Biryani options in Hyderabad. Review and approve in the app.',
              },
            ],
          },
        ])
      },
    })

    const app = createApp({
      db,
      allowedOriginHostnames: ['localhost'],
      clock: fixedClock,
      llmClient: mockedLlm,
    })
    const res = await app.fetch(
      new Request('http://127.0.0.1/api/genie/chat', {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ message: 'Find paneer biryani in Hyderabad' }),
      }),
    )
    assert.equal(res.status, 200)
    const turn = (await res.json()) as any
    assert.equal(turn.toolCalls.length, 2)
    assert.equal(turn.toolCalls[0].name, 'search_restaurants')
    assert.equal(turn.toolCalls[0].ok, true)
    assert.equal(turn.toolCalls[1].duplicate, true)
    assert.match(turn.toolCalls[1].summary, /Reused prior result/)
    assert.equal(turn.toolCalls.filter((t: any) => !t.duplicate).length, 1)
    assert.equal(turn.reply, 'I found Paneer Biryani options in Hyderabad. Review and approve in the app.')

    // The first tool output must carry matchingDishes so the model need not re-search or open menus.
    const firstOutput = JSON.parse(
      String(seenRequests[1]!.find((i: any) => i['type'] === 'function_call_output')?.['output']),
    )
    assert.ok(firstOutput.restaurants[0].matchingDishes.length > 0)
  })

  test('Genie appends required soft-budget and high-value advisories when the model omits them', async () => {
    const token = await createEvalToken({ diet: 'veg', allergens: [], city: 'Hyderabad', budget: 400 })
    let call = 0
    const mockedLlm = createGroqClient({
      config: {
        apiKey: 'gsk_mock_key_for_integration',
        model: 'openai/gpt-oss-120b',
        baseUrl: 'https://api.groq.com/openai/v1',
        timeoutMs: 5_000,
        maxToolIterations: 8,
      },
      fetchFn: async (_url, init) => {
        const body = JSON.parse(String(init?.body))
        call++
        const mk = (output: unknown[]) =>
          new Response(
            JSON.stringify({
              id: `resp_advisory_${call}`,
              status: 'completed',
              model: 'openai/gpt-oss-120b',
              output,
              usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 },
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          )
        if (call === 1) {
          return mk([
            {
              type: 'function_call',
              call_id: 'add_big',
              name: 'add_to_cart',
              arguments: JSON.stringify({ restaurantId: 'R004', dishId: 'D0087', quantity: 10 }),
            },
          ])
        }
        if (call === 2) {
          return mk([{ type: 'function_call', call_id: 'preview_big', name: 'preview_order', arguments: '{}' }])
        }
        return mk([
          {
            type: 'message',
            content: [
              {
                type: 'output_text',
                text: 'Here is your order preview. Please approve checkout in the app.',
              },
            ],
          },
        ])
      },
    })

    const app = createApp({
      db,
      allowedOriginHostnames: ['localhost'],
      clock: fixedClock,
      llmClient: mockedLlm,
    })
    const res = await app.fetch(
      new Request('http://127.0.0.1/api/genie/chat', {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ message: 'order 10 paneer biryanis for the office' }),
      }),
    )
    assert.equal(res.status, 200)
    const turn = (await res.json()) as any
    assert.equal(turn.preview.total, '2310.00')
    assert.equal(turn.preview.highValue, true)
    assert.match(turn.reply, /Here is your order preview\./)
    assert.match(turn.reply, /above your usual ₹400\.00 budget/)
    assert.match(turn.reply, /separate high-value acknowledgement is required/i)
  })

  test('Genie composes a final tool-free answer when the step budget is exhausted', async () => {
    const token = await createEvalToken({ diet: 'veg', allergens: [], city: 'Pune' })
    const requests: any[] = []
    let call = 0
    const mockedLlm = createGroqClient({
      config: {
        apiKey: 'gsk_mock_key_for_integration',
        model: 'openai/gpt-oss-120b',
        baseUrl: 'https://api.groq.com/openai/v1',
        timeoutMs: 5_000,
        maxToolIterations: 2,
      },
      fetchFn: async (_url, init) => {
        const body = JSON.parse(String(init?.body))
        requests.push(body)
        call++
        const mk = (output: unknown[]) =>
          new Response(
            JSON.stringify({
              id: `resp_limit_${call}`,
              status: 'completed',
              model: 'openai/gpt-oss-120b',
              output,
              usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 },
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          )
        // Any tool-enabled request keeps asking for a different read-only tool so the step budget is exhausted.
        if (Array.isArray(body.tools) && body.tools.length > 0) {
          const input = body.input as any[]
          const hasSearch = input.some((i) => i['type'] === 'function_call' && i['name'] === 'search_restaurants')
          return mk([
            hasSearch
              ? { type: 'function_call', call_id: `s${call}`, name: 'view_cart', arguments: '{}' }
              : {
                type: 'function_call',
                call_id: `s${call}`,
                name: 'search_restaurants',
                arguments: JSON.stringify({ city: 'Pune', openNow: true }),
              },
          ])
        }
        // Final synthesis call must be tool-free and explicitly instruct the model not to call tools.
        const lastUser = [...(body.input as any[])].reverse().find((i) => i['role'] === 'user')
        assert.match(String(lastUser?.content ?? ''), /Do not call any tools/i)
        return mk([
          {
            type: 'message',
            content: [
              {
                type: 'output_text',
                text: 'I found open Pune restaurants; which dish would you like to order?',
              },
            ],
          },
        ])
      },
    })

    const app = createApp({
      db,
      allowedOriginHostnames: ['localhost'],
      clock: fixedClock,
      llmClient: mockedLlm,
      groq: {
        apiKey: 'gsk_mock_key_for_integration',
        model: 'openai/gpt-oss-120b',
        baseUrl: 'https://api.groq.com/openai/v1',
        timeoutMs: 5_000,
        maxToolIterations: 2,
      },
    })
    const res = await app.fetch(
      new Request('http://127.0.0.1/api/genie/chat', {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ message: 'Show me open restaurants in Pune' }),
      }),
    )
    assert.equal(res.status, 200)
    const turn = (await res.json()) as any
    assert.equal(turn.toolCalls.length, 2)
    assert.equal(turn.reply, 'I found open Pune restaurants; which dish would you like to order?')
    // 2 tool steps + 1 synthesis call; usage accumulates across all three.
    assert.equal(requests.length, 3)
    assert.equal(requests[2].tools, undefined)
    assert.equal(turn.usage.totalTokens, 45)
    assert.equal(turn.clarifyingQuestion, true)
  })

  test('Genie caps distinct search_restaurants calls per turn so synonym loops cannot exhaust the step budget', async () => {
    const token = await createEvalToken({ diet: 'veg', allergens: [], city: 'Pune' })
    const queries = ['snack', 'samosa', 'chaat', 'pakora']
    let call = 0
    const mockedLlm = createGroqClient({
      config: {
        apiKey: 'gsk_mock_key_for_integration',
        model: 'openai/gpt-oss-120b',
        baseUrl: 'https://api.groq.com/openai/v1',
        timeoutMs: 5_000,
        maxToolIterations: 8,
      },
      fetchFn: async (_url, init) => {
        const body = JSON.parse(String(init?.body))
        call++
        const input = body.input as any[]
        const outputs = input.filter((i) => i['type'] === 'function_call_output')
        const mk = (output: unknown[]) =>
          new Response(
            JSON.stringify({
              id: `resp_cap_${call}`,
              status: 'completed',
              model: 'openai/gpt-oss-120b',
              output,
              usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 },
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          )
        if (outputs.length < 4) {
          return mk([
            {
              type: 'function_call',
              call_id: `q${call}`,
              name: 'search_restaurants',
              arguments: JSON.stringify({ city: 'Pune', query: queries[outputs.length] }),
            },
          ])
        }
        // The first three searches executed normally; the fourth was refused by the safeguard.
        for (let i = 0; i < 3; i++) {
          const out = JSON.parse(String(outputs[i]?.['output'] ?? '{}'))
          assert.ok(Array.isArray(out.restaurants))
        }
        const lastOutput = JSON.parse(String(outputs[3]?.['output'] ?? '{}'))
        assert.equal(lastOutput.error.code, 'SEARCH_LIMIT_REACHED')
        return mk([
          {
            type: 'message',
            content: [
              {
                type: 'output_text',
                text: 'I could not find that snack; would you like a veg starter instead?',
              },
            ],
          },
        ])
      },
    })

    const app = createApp({
      db,
      allowedOriginHostnames: ['localhost'],
      clock: fixedClock,
      llmClient: mockedLlm,
    })
    const res = await app.fetch(
      new Request('http://127.0.0.1/api/genie/chat', {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ message: 'Add one veg snack under ₹200 total' }),
      }),
    )
    assert.equal(res.status, 200)
    const turn = (await res.json()) as any
    assert.equal(turn.toolCalls.length, 4)
    assert.deepEqual(
      turn.toolCalls.map((t: any) => t.ok),
      [true, true, true, false],
    )
    assert.match(turn.toolCalls[3].summary, /SEARCH_LIMIT_REACHED/)
    assert.equal(turn.reply, 'I could not find that snack; would you like a veg starter instead?')
  })
})
