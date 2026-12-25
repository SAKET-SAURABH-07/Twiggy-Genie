/**
 * H-02 and M-03: budget and high-value are separate questions, and what an MCP client says about its
 * user is stored as an unverified claim, never as the customer's approval.
 * Approval and history rows are read from the database, not from the API's answer.
 */
import assert from 'node:assert/strict'
import { beforeEach, describe, test } from 'node:test'
import { eq } from 'drizzle-orm'
import * as schema from '../../../src/db/schema/index.ts'
import { createHarness } from '../../support/harness.ts'

/** `hour` UTC, `days` from today. 14:00 UTC is 19:30 IST; 21:30 UTC is 03:00 IST, when R001 is closed. */
const at = (days: number, hour = 14, minute = 0) => { const n = new Date(); return new Date(Date.UTC(n.getUTCFullYear(), n.getUTCMonth(), n.getUTCDate() + days, hour, minute)) }
let now = at(1)
const h = createHarness(() => ({ clock: () => now }))
const { api, newUser, chat, mcp } = h
beforeEach(() => { now = at(1) })

type Flags = { acknowledgeHighValue?: boolean; acknowledgeOverBudget?: boolean }
const HIGH: Flags = { acknowledgeHighValue: true }
const BUDGET: Flags = { acknowledgeOverBudget: true }
const BOTH: Flags = { ...HIGH, ...BUDGET }

/** D0001 costs ₹343 and delivery ₹30: one is ₹373, six are ₹2,088. */
async function prepared({ quantity = 1, budget, base }: { quantity?: number; budget?: number; base?: string } = {}) {
  const token = await newUser(budget === undefined ? {} : { budget })
  const { call, client } = await mcp(token, base)
  await call('add_to_cart', { dishId: 'D0001', quantity })
  const preview = (await call('preview_order')).data
  assert.ok(preview.confirmationId, JSON.stringify(preview))
  const place = (args: Record<string, unknown> = {}) => call('place_order', { confirmationId: preview.confirmationId, ...args })
  return { token, call, client, place, preview, confirmationId: preview.confirmationId as string }
}
const orders = async (token: string) => (await api('/api/orders', token)).json.orders as any[]
const approvals = async (confirmationId: string) =>
  (await h.db.select().from(schema.orderConfirmationApprovals).where(eq(schema.orderConfirmationApprovals.confirmationId, confirmationId))).map((row) => row.kind).sort()
const history = async (orderId: string) =>
  (await h.db.select().from(schema.orderStatusHistory).where(eq(schema.orderStatusHistory.orderId, orderId))).map((row) => [row.toStatus, row.changedBy, row.note])
const approve = (token: string, preview: any, kind: 'NORMAL' | 'HIGH_VALUE') =>
  api(`/api/orders/confirmations/${preview.confirmationId}/approve`, token, 'POST', { kind, snapshotHash: preview.snapshotHash })
const claim = (normal: string, highValue: string, overBudget: string) =>
  ['PLACED', 'system', `[MCP CLIENT ASSERTION] normal=${normal}; high_value=${highValue}; over_budget=${overBudget}; not verified as customer consent`]

describe('every combination of flags', () => {
  const flagSets: Array<[string, Flags]> = [['no flags', {}], ['high-value only', HIGH], ['budget only', BUDGET], ['both flags', BOTH]]
  // For each order: what is missing with no flags, high-value only, budget only, both.
  const cases: Array<[string, { quantity?: number; budget?: number }, string[][], [string, string]]> = [
    ['within both limits', {}, [[], [], [], []], ['not_required', 'not_required']],
    ['over budget only', { budget: 300 }, [['OVER_BUDGET'], ['OVER_BUDGET'], [], []], ['not_required', 'asserted']],
    ['above ₹2,000 only', { quantity: 6 }, [['HIGH_VALUE'], [], ['HIGH_VALUE'], []], ['asserted', 'not_required']],
    ['over both', { quantity: 6, budget: 400 }, [['HIGH_VALUE', 'OVER_BUDGET'], ['OVER_BUDGET'], ['HIGH_VALUE'], []], ['asserted', 'asserted']],
  ]
  for (const [name, setup, missingBy, recorded] of cases) {
    for (const [index, [flagName, flags]] of flagSets.entries()) {
      const missing = missingBy[index]!
      test(`${name}, ${flagName}: ${missing.length === 0 ? 'placed' : `refused for ${missing.join(' and ')}`}`, async () => {
        const { token, place, client, confirmationId } = await prepared(setup)
        const { isError, data } = await place(flags)
        const placed = await orders(token)
        if (missing.length === 0) {
          assert.deepEqual([isError, data.order?.status, placed.length], [false, 'PLACED', 1], JSON.stringify(data))
          assert.deepEqual(await history(data.order.id), [claim('asserted', ...recorded)])
        } else {
          assert.equal(placed.length, 0, 'an order was placed without the missing approval')
          assert.equal(isError, true)
          assert.equal(data.error.code, missing[0] === 'HIGH_VALUE' ? 'HIGH_VALUE_APPROVAL_REQUIRED' : 'BUDGET_APPROVAL_REQUIRED')
          assert.deepEqual(data.error.details?.missing, missing)
          // The message names every flag still needed, and none that is not.
          assert.equal(/acknowledgeHighValue: true/.test(data.error.message), missing.includes('HIGH_VALUE'), data.error.message)
          assert.equal(/acknowledgeOverBudget: true/.test(data.error.message), missing.includes('OVER_BUDGET'), data.error.message)
        }
        assert.deepEqual(await approvals(confirmationId), [], 'a client claim must not become a customer approval')
        await client.close()
      })
    }
  }
})

describe('a client claim is never the customer’s approval', () => {
  test('after a failed MCP attempt, nothing is left that REST could place with', async () => {
    const { token, place, client, preview, confirmationId } = await prepared()
    now = at(1, 21, 30)
    assert.equal((await place(BOTH)).data.error.code, 'RESTAURANT_CLOSED')
    now = at(1)
    const rest = await api('/api/orders', token, 'POST', { confirmationId })
    assert.equal((await orders(token)).length, 0, 'REST placed an order the customer never approved')
    assert.deepEqual([rest.json.error.code, await approvals(confirmationId)], ['APPROVAL_REQUIRED', []])
    // The customer's own approval still works afterwards.
    assert.equal((await approve(token, preview, 'NORMAL')).status, 200)
    assert.equal((await api('/api/orders', token, 'POST', { confirmationId })).status, 201)
    await client.close()
  })

  test('approvals the customer really gave in the app are recorded as theirs, even when MCP places the order', async () => {
    const { token, place, client, preview, confirmationId } = await prepared({ quantity: 6 })
    await approve(token, preview, 'NORMAL')
    await approve(token, preview, 'HIGH_VALUE')
    const { order } = (await place()).data
    assert.deepEqual(await history(order.id), [['PLACED', 'customer', 'order placed via MCP']])
    assert.deepEqual(await approvals(confirmationId), ['HIGH_VALUE', 'NORMAL'])
    await client.close()
  })

  test('a real approval and a claim on one order are told apart', async () => {
    const { token, place, client, preview, confirmationId } = await prepared({ quantity: 6 })
    await approve(token, preview, 'NORMAL')
    assert.deepEqual((await place()).data.error.details?.missing, ['HIGH_VALUE'])
    const { order } = (await place(HIGH)).data
    assert.deepEqual(await history(order.id), [claim('customer_approved', 'asserted', 'not_required')])
    assert.deepEqual(await approvals(confirmationId), ['NORMAL'])
    await client.close()
  })

  test('the tools and tracking describe it as unverified', async () => {
    const { call, place, client } = await prepared()
    const tool = (await client.listTools()).tools.find((t) => t.name === 'place_order')!
    assert.match(tool.description!, /unverified/i)
    for (const flag of ['acknowledgeHighValue', 'acknowledgeOverBudget']) {
      assert.match((tool.inputSchema.properties as any)[flag].description, /your claim|unverified/i, flag)
    }
    const { order } = (await place()).data
    const tracked = (await call('track_order', { orderId: order.id })).data
    assert.deepEqual([tracked.history[0].changedBy, /not verified as customer consent/.test(tracked.history[0].note)], ['system', true])
    await client.close()
  })
})

describe('flags never get past the other checks', () => {
  test('repeated calls: refused, then flagged, then used up', async () => {
    const { token, place, client } = await prepared({ quantity: 6, budget: 400 })
    for (let i = 0; i < 2; i++) assert.equal((await place()).data.error.code, 'HIGH_VALUE_APPROVAL_REQUIRED')
    // An earlier flag is not remembered: each call must carry everything it relies on.
    assert.equal((await place(HIGH)).data.error.code, 'BUDGET_APPROVAL_REQUIRED')
    assert.equal((await place(BUDGET)).data.error.code, 'HIGH_VALUE_APPROVAL_REQUIRED')
    const { order } = (await place(BOTH)).data
    assert.equal((await place(BOTH)).data.error.code, 'CONFIRMATION_ALREADY_CONSUMED')
    assert.deepEqual([(await orders(token)).length, (await history(order.id)).length], [1, 1])
    await client.close()
  })

  test('the same retry key returns the same order, and parallel calls place one', async () => {
    const one = await prepared()
    const first = (await one.place({ idempotencyKey: 'retry' })).data.order
    assert.equal((await one.place({ idempotencyKey: 'retry' })).data.order.id, first.id)
    assert.equal((await history(first.id)).length, 1)
    await one.client.close()

    const two = await prepared({ quantity: 6 })
    const results = await Promise.all(Array.from({ length: 6 }, () => two.place(HIGH)))
    assert.deepEqual([results.filter((r) => !r.isError).length, (await orders(two.token)).length], [1, 1])
    await two.client.close()
  })

  test('a changed cart is refused whatever the flags say', async () => {
    const { token, place, client, confirmationId } = await prepared({ quantity: 6, budget: 400 })
    await api('/api/cart/items/D0001', token, 'PATCH', { quantity: 7 })
    for (const flags of [{}, HIGH, BUDGET, BOTH]) assert.equal((await place(flags)).data.error.code, 'CART_CHANGED')
    assert.deepEqual([(await orders(token)).length, await approvals(confirmationId)], [0, []])
    await client.close()
  })

  test('an expired confirmation is refused whatever the flags say', async () => {
    now = at(-1)
    const { token, place, client, confirmationId } = await prepared({ quantity: 6, budget: 400 })
    now = at(1)
    for (const flags of [{}, HIGH, BUDGET, BOTH]) assert.equal((await place(flags)).data.error.code, 'CONFIRMATION_EXPIRED')
    assert.deepEqual([(await orders(token)).length, await approvals(confirmationId)], [0, []])
    await client.close()
  })

  test('another customer’s confirmation is refused whatever the flags say', async () => {
    const mine = await prepared()
    const theirs = await prepared()
    assert.equal((await theirs.call('place_order', { confirmationId: mine.confirmationId, ...BOTH })).data.error.code, 'CONFIRMATION_NOT_FOUND')
    assert.equal((await orders(mine.token)).length + (await orders(theirs.token)).length, 0)
    await mine.client.close()
    await theirs.client.close()
  })
})

describe('the other ways to approve are unchanged', () => {
  test('REST rejects client flags, and its own approval works and is recorded as the customer’s', async () => {
    const { token, client, preview, confirmationId } = await prepared({ budget: 300 })
    for (const extra of [HIGH, BUDGET, BOTH, { clientAssertion: { highValue: true, overBudget: true } }]) {
      assert.equal((await api('/api/orders', token, 'POST', { confirmationId, ...extra })).status, 400)
    }
    assert.equal((await api('/api/orders', token, 'POST', { confirmationId })).json.error.code, 'APPROVAL_REQUIRED')
    await approve(token, preview, 'NORMAL')
    const { order } = (await api('/api/orders', token, 'POST', { confirmationId })).json
    assert.deepEqual(await history(order.id), [['PLACED', 'customer', 'order placed']])
    assert.deepEqual(await approvals(confirmationId), ['NORMAL'])
    await client.close()
  })

  test('REST still needs the high-value approval', async () => {
    const { token, client, preview, confirmationId } = await prepared({ quantity: 6 })
    await approve(token, preview, 'NORMAL')
    assert.equal((await api('/api/orders', token, 'POST', { confirmationId })).json.error.code, 'HIGH_VALUE_APPROVAL_REQUIRED')
    assert.equal((await orders(token)).length, 0)
    await client.close()
  })

  test('a yes in Genie still creates the customer’s own approvals', async () => {
    const token = await newUser({ budget: 400 })
    h.script(({ outputs }) =>
      outputs.length === 0 ? { tools: [{ name: 'add_to_cart', args: { dishId: 'D0001', quantity: 6 } }] }
      : outputs.length === 1 ? { tools: [{ name: 'preview_order' }] }
      : { text: 'This is ₹2,088. Shall I place this order?' })
    const { conversationId, preview } = await chat(token, 'order six')
    assert.equal((await chat(token, 'yes', conversationId)).order, null)
    const { order } = await chat(token, 'yes', conversationId)
    assert.deepEqual(await history(order.id), [['PLACED', 'customer', 'order placed; customer said yes in chat']])
    assert.deepEqual(await approvals(preview.confirmationId), ['HIGH_VALUE', 'NORMAL'])
  })

  test('app mode: flags have no effect, and the customer’s approval is still required', async () => {
    const base = await h.listen({ placeOrderConsent: 'app' })
    const { token, place, client, preview, confirmationId } = await prepared({ quantity: 6, budget: 400, base })
    const refused = (await place(BOTH)).data.error
    assert.deepEqual([refused.code, typeof refused.details.reviewUrl], ['APPROVAL_REQUIRED', 'string'])
    await approve(token, preview, 'NORMAL')
    assert.equal((await place(BOTH)).data.error.code, 'HIGH_VALUE_APPROVAL_REQUIRED')
    await approve(token, preview, 'HIGH_VALUE')
    const { order } = (await place()).data
    assert.deepEqual(await history(order.id), [['PLACED', 'customer', 'order placed via MCP']])
    assert.deepEqual(await approvals(confirmationId), ['HIGH_VALUE', 'NORMAL'])
    await client.close()
  })
})
