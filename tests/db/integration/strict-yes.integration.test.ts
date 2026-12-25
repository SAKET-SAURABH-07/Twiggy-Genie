/** H-01 through the real chat route: an unclear reply reaches Genie and places nothing. */
import assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import { createHarness } from '../../support/harness.ts'

// Tomorrow at 19:30 IST: ordinary restaurants are open and a new confirmation is unexpired.
const DINNER = ((n: Date) => { const t = Date.UTC(n.getUTCFullYear(), n.getUTCMonth(), n.getUTCDate() + 1, 14, 0); return () => new Date(t) })(new Date())
const h = createHarness(() => ({ clock: DINNER }))
const { api, newUser, chat } = h

/** Genie prepares D0001 (₹343 each, ₹30 delivery) and asks. */
async function prepared(quantity = 1) {
  const token = await newUser()
  h.script(({ outputs }) =>
    outputs.length === 0 ? { tools: [{ name: 'add_to_cart', args: { dishId: 'D0001', quantity } }] }
    : outputs.length === 1 ? { tools: [{ name: 'preview_order' }] }
    : { text: 'I have prepared your order. Shall I place it?' })
  const turn = await chat(token, 'order it for me')
  assert.ok(turn.preview, JSON.stringify(turn).slice(0, 300))
  h.script(() => ({ text: 'MODEL WAS ASKED' }))
  return { token, conversationId: turn.conversationId as string, preview: turn.preview }
}
const orders = async (token: string) => (await api('/api/orders', token)).json.orders

describe('strict yes in chat', () => {
  for (const reply of ['yes 2', 'yes 2 more please', 'ok without any', 'yes ❌', 'ok नहीं', 'haan do', 'Yes, place the ₹300 order', 'yes 373']) {
    test(`"${reply}" goes to Genie and places nothing`, async () => {
      const { token, conversationId } = await prepared()
      const turn = await chat(token, reply, conversationId)
      assert.deepEqual([turn.order, turn.reply, (await orders(token)).length], [null, 'MODEL WAS ASKED', 0])
    })
  }

  test('an unclear reply does not count as the second yes above ₹2,000', async () => {
    const { token, conversationId } = await prepared(6)
    assert.match((await chat(token, 'yes', conversationId)).reply, /above ₹2,000/)
    assert.equal((await chat(token, 'yes 2', conversationId)).reply, 'MODEL WAS ASKED')
    assert.equal((await orders(token)).length, 0)
  })

  test('naming the right total places the order', async () => {
    const { token, conversationId } = await prepared()
    const done = await chat(token, 'Yes, place the ₹373 order', conversationId)
    assert.deepEqual([done.order?.status, done.order?.total], ['PLACED', '373.00'])
  })

  test('"Yes, place the ₹2,088 order" works at both steps of a large order', async () => {
    const { token, conversationId } = await prepared(6)
    const first = await chat(token, 'Yes, place the ₹2,088 order', conversationId)
    assert.deepEqual([first.order, (await orders(token)).length], [null, 0])
    assert.match(first.reply, /above ₹2,000/)
    assert.equal((await chat(token, 'Yes, place the ₹2,088 order', conversationId)).order.total, '2088.00')
  })
})
