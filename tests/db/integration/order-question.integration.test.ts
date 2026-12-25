/** N-01 through the real chat route: a bare yes places an order only when Genie's question was about placing it. */
import assert from 'node:assert/strict'
import { beforeEach, describe, test } from 'node:test'
import { createHarness } from '../../support/harness.ts'

/** 19:30 IST, `days` from today. Tomorrow keeps a new confirmation unexpired; yesterday makes one that has expired. */
const dinner = (days: number) => { const n = new Date(); return new Date(Date.UTC(n.getUTCFullYear(), n.getUTCMonth(), n.getUTCDate() + days, 14, 0)) }
let now = dinner(1)
const h = createHarness(() => ({ clock: () => now }))
const { api, newUser, chat } = h
beforeEach(() => { now = dinner(1) })

const ORDER_QUESTION = 'I have prepared your order. Shall I place this order?'
const DESSERT_QUESTION = 'Your dosa is ready to order at ₹373. Would you like to add a dessert?'

/** Genie prepares D0001 (₹343 each, ₹30 delivery) and then says `text`. */
async function prepared(text: string, { quantity = 1, message = 'order it for me' } = {}) {
  const token = await newUser()
  h.script(({ outputs }) =>
    outputs.length === 0 ? { tools: [{ name: 'add_to_cart', args: { dishId: 'D0001', quantity } }] }
    : outputs.length === 1 ? { tools: [{ name: 'preview_order' }] }
    : { text })
  const turn = await chat(token, message)
  assert.ok(turn.preview, JSON.stringify(turn).slice(0, 300))
  h.script(() => ({ text: 'MODEL WAS ASKED' }))
  return { token, conversationId: turn.conversationId as string, turn }
}
const orders = async (token: string) => (await api('/api/orders', token)).json.orders

describe('a yes answers the question Genie asked', () => {
  test('after "Shall I place this order?" a bare yes places exactly the prepared order', async () => {
    const { token, conversationId, turn } = await prepared(ORDER_QUESTION)
    assert.equal(turn.reply, ORDER_QUESTION, 'a reply that already asks is left alone')
    const done = await chat(token, 'yes', conversationId)
    assert.deepEqual([done.order?.status, done.order?.total, (await orders(token)).length], ['PLACED', turn.preview.total, 1])
  })

  for (const [name, text] of [
    ['an unrelated question', DESSERT_QUESTION],
    ['an unrelated question without a question mark', 'Your order is ready.\nWould you like a dessert with it'],
    ['an offer to say yes to something else', 'Your order is ready. Say yes to add a gulab jamun.'],
    ['several questions', 'Shall I place this order? Would you like to add a dessert?'],
    ['several questions, the order last', 'Would you like to add a dessert? Shall I place this order?'],
    ['one question with two choices', 'Shall I place this order, or would you like to add a dessert?'],
    ['a question about ordering something else', 'Your dosa is ready. Shall I order a gulab jamun too?'],
    ['a question naming another total', 'Shall I place this order for ₹300?'],
  ] as const) {
    test(`a bare yes after ${name} places nothing`, async () => {
      const { token, conversationId, turn } = await prepared(text)
      const answer = await chat(token, 'yes', conversationId)
      assert.equal((await orders(token)).length, 0, 'an order was placed')
      assert.deepEqual([answer.order, answer.reply], [null, 'MODEL WAS ASKED'])
      assert.match(turn.reply, /To place the prepared order, reply "place the order"\.$/)
    })
  }

  test('when Genie asks nothing, the server asks, and a yes answers that', async () => {
    const { token, conversationId, turn } = await prepared('Your dosa from the kitchen comes to ₹373.')
    assert.match(turn.reply, /Shall I place this order\?$/)
    assert.equal((await chat(token, 'yes', conversationId)).order?.status, 'PLACED')
  })

  for (const reply of ['place the order', 'Yes, place the ₹373 order', 'Yes, place it']) {
    test(`"${reply}" is explicit, so it works after an unrelated question`, async () => {
      const { token, conversationId } = await prepared(DESSERT_QUESTION)
      const done = await chat(token, reply, conversationId)
      assert.deepEqual([done.order?.status, done.order?.total], ['PLACED', '373.00'])
    })
  }

  for (const reply of ['ok', 'go ahead', 'yes, do it', 'yes, order it', 'haan kar do', 'Yes, place the ₹300 order', 'place the order 2', 'place the order and a lassi']) {
    test(`"${reply}" is not explicit enough after an unrelated question`, async () => {
      const { token, conversationId } = await prepared(DESSERT_QUESTION)
      const answer = await chat(token, reply, conversationId)
      assert.deepEqual([answer.order, answer.reply, (await orders(token)).length], [null, 'MODEL WAS ASKED', 0])
    })
  }

  test('an explicit order above ₹2,000 still needs the second yes', async () => {
    const { token, conversationId } = await prepared('This is a large order. Would you like to add a dessert?', { quantity: 6 })
    const first = await chat(token, 'place the order', conversationId)
    assert.deepEqual([first.order, (await orders(token)).length], [null, 0])
    assert.match(first.reply, /above ₹2,000/)
    assert.equal((await chat(token, 'yes', conversationId)).order?.total, '2088.00')
  })

  test('an explicit order never uses an expired price or a changed cart', async () => {
    now = dinner(-1)
    const old = await prepared(DESSERT_QUESTION)
    now = dinner(1)
    const expired = await chat(old.token, 'place the order', old.conversationId)
    assert.equal(expired.order, null)
    assert.match(expired.reply, /has expired.*Shall I place this order\?/s)

    const { token, conversationId } = await prepared(DESSERT_QUESTION)
    await api('/api/cart/items/D0001', token, 'PATCH', { quantity: 3 })
    const changed = await chat(token, 'place the order', conversationId)
    assert.deepEqual([changed.order, changed.preview.total], [null, '1059.00'])
    assert.equal((await orders(old.token)).length + (await orders(token)).length, 0)
  })

  test('the server asks in the customer’s language', async () => {
    const hinglish = await prepared('Aapka dosa taiyaar hai.', { message: 'mujhe dosa chahiye bhai' })
    assert.match(hinglish.turn.reply, /Kya main yeh order place kar doon\?$/)
    assert.equal((await chat(hinglish.token, 'haan', hinglish.conversationId)).order?.status, 'PLACED')
    const hindi = await prepared('क्या आप मिठाई भी लेंगे?', { message: 'मुझे डोसा चाहिए' })
    assert.equal((await chat(hindi.token, 'हाँ', hindi.conversationId)).reply, 'MODEL WAS ASKED')
    assert.equal((await orders(hindi.token)).length, 0)
  })

  test('the added line is streamed and saved exactly as returned', async () => {
    const token = await newUser()
    h.script(({ outputs }) =>
      outputs.length === 0 ? { tools: [{ name: 'add_to_cart', args: { dishId: 'D0001' } }] }
      : outputs.length === 1 ? { tools: [{ name: 'preview_order' }] }
      : { text: DESSERT_QUESTION })
    const response = await fetch(`${h.base}/api/genie/chat`, {
      method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: JSON.stringify({ message: 'order it for me', stream: true }),
    })
    const events = (await response.text()).split('\n').filter((l) => l.startsWith('data:')).map((l) => JSON.parse(l.slice(5)))
    const done = events.find((e) => e.type === 'done')
    assert.match(done.reply, /place the order"\.$/)
    assert.equal(events.filter((e) => e.type === 'delta').map((e) => e.text).join(''), done.reply)
    const saved = (await api(`/api/genie/conversations/${done.conversationId}`, token)).json.messages
    assert.equal(saved.at(-1).content, done.reply)
  })
})
