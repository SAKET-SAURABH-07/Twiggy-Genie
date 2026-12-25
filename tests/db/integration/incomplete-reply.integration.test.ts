/** A model reply that stops half-way, through the real chat route, tools and database. */
import assert from 'node:assert/strict'
import { beforeEach, describe, test } from 'node:test'
import { emptyLlmUsage, type LlmClient, type LlmRequest } from '../../../src/domain/llm-client.ts'
import { createHarness } from '../../support/harness.ts'

type Call = { name: string; args?: Record<string, unknown> }
type Reply = { text?: string; tools?: Call[]; status?: string; fails?: boolean }
let replies: Reply[] = []
let requests: LlmRequest[] = []
let calls = 0
/** Sends `replies` in order. Unlike the usual script, it also decides how each one ended. */
const client: LlmClient = {
  provider: 'sarvam', isConfigured: () => true, getModel: () => 'scripted',
  async createResponse(request) {
    requests.push(structuredClone({ ...request, onTextDelta: undefined }))
    const reply = replies.shift() ?? { text: 'NO MORE REPLIES' }
    if (reply.fails) throw new Error('provider down')
    if (reply.text) await request.onTextDelta?.(reply.text)
    return {
      id: 'x', model: 'scripted', status: reply.status ?? 'stop', text: reply.text ?? '', usage: emptyLlmUsage(),
      functionCalls: (reply.tools ?? []).map(({ name, args = {} }) => ({ callId: `c${++calls}`, name, argumentsRaw: JSON.stringify(args), argumentsParsed: args })),
    }
  },
}
const dinner = () => { const n = new Date(); return new Date(Date.UTC(n.getUTCFullYear(), n.getUTCMonth(), n.getUTCDate() + 1, 14, 0)) }
const h = createHarness(() => ({ llmClient: client, clock: dinner }))
const { api, newUser, chat } = h
beforeEach(() => { requests = [] })

const FIND: Reply = { tools: [{ name: 'search_restaurants', args: { openNow: true } }] }
const ADD: Reply = { tools: [{ name: 'add_to_cart', args: { dishId: 'D2118', quantity: 1 } }] }
const PREPARE: Reply = { tools: [{ name: 'preview_order' }] }
const HALF = 'Here are some options:\n\n- Idli Sambar at Chaat Hub 1, ₹343\n- Masala Dosa'
const WHOLE = 'Try Idli Sambar at Chaat Hub 1 for ₹343. Shall I add it?'
const items = async (token: string) => (await api('/api/cart', token)).json.items.map((i: any) => [i.dishId, i.quantity])
const orders = async (token: string) => (await api('/api/orders', token)).json.orders.length
const saved = async (token: string, id: string) => (await api(`/api/genie/conversations/${id}`, token)).json.messages.at(-1).content

describe('a reply that stops early', () => {
  test('a finished reply is used as it is, with room to think and no second request', async () => {
    replies = [FIND, { text: WHOLE }]
    const turn = await chat(await newUser(), 'suggest something')
    assert.equal(turn.reply, WHOLE)
    assert.equal(requests.length, 2)
  })

  test('every request leaves room for hidden reasoning', async () => {
    replies = [FIND, { text: WHOLE }]
    await chat(await newUser(), 'suggest something')
    assert.deepEqual(requests.map((r) => r.maxOutputTokens), [4096, 4096])
  })

  for (const status of ['length', 'interrupted']) {
    test(`a half-finished list is replaced by a whole answer (${status})`, async () => {
      const token = await newUser()
      replies = [FIND, { text: HALF, status }, { text: WHOLE }]
      const turn = await chat(token, 'suggest something')
      assert.equal(turn.reply, WHOLE)
      assert.equal(requests.length, 3)
      assert.equal(requests[2]!.tools, undefined, 'the second attempt has no tools to run again')
      assert.equal(await saved(token, turn.conversationId), WHOLE)
      assert.equal(turn.toolCalls.length, 1)
    })
  }

  test('after a dish was added and prepared, recovery repeats neither', async () => {
    const token = await newUser()
    replies = [ADD, PREPARE, { text: 'I added the Masala Dosa and the total', status: 'length' }, { text: 'One Masala Dosa, ₹302 with delivery. Shall I place this order?' }]
    const turn = await chat(token, 'order a masala dosa')
    assert.equal(turn.reply, 'One Masala Dosa, ₹302 with delivery. Shall I place this order?')
    assert.deepEqual(await items(token), [['D2118', 1]])
    assert.deepEqual(turn.toolCalls.map((c: any) => c.name), ['add_to_cart', 'preview_order'])
    assert.equal(await orders(token), 0)
    assert.equal((await chat(token, 'yes', turn.conversationId)).order?.total, '302.00')
    assert.equal(await orders(token), 1)
  })

  test('a tool call from a cut-off reply is not run, because its arguments may be cut too', async () => {
    const token = await newUser()
    replies = [{ ...ADD, status: 'length' }, { tools: [{ name: 'add_to_cart', args: { dishId: 'D2118', quantity: 2 } }] }, PREPARE, { text: 'Shall I place this order?' }]
    const turn = await chat(token, 'order two masala dosas')
    assert.deepEqual(await items(token), [['D2118', 2]])
    assert.equal(turn.preview?.total, '574.00')
    assert.deepEqual(turn.toolCalls.map((c: any) => c.name), ['add_to_cart', 'preview_order'])
  })

  test('tool calls that keep being cut off are never run', async () => {
    const token = await newUser()
    replies = Array.from({ length: 12 }, () => ({ ...ADD, status: 'length' }))
    const turn = await chat(token, 'order a masala dosa')
    assert.deepEqual(await items(token), [])
    assert.equal(turn.preview, null)
    assert.ok(requests.length <= 4, `${requests.length} requests`)
  })
})

describe('when the second attempt fails too', () => {
  for (const [how, second] of [['is cut off again', { text: 'Some options are:\n- Pav', status: 'length' }], ['is empty', { text: '', status: 'length' }], ['cannot be reached', { fails: true }]] as const) {
    test(`it says the answer is incomplete and shows only whole lines (${how})`, async () => {
      const token = await newUser()
      replies = [FIND, { text: HALF, status: 'length' }, second]
      const turn = await chat(token, 'suggest something')
      assert.match(turn.reply, /Idli Sambar at Chaat Hub 1, ₹343/)
      assert.doesNotMatch(turn.reply, /Masala Dosa|Pav/)
      assert.match(turn.reply, /cut short/i)
      assert.match(turn.reply, /\?$/)
      assert.deepEqual([turn.order, turn.preview, await orders(token)], [null, null, 0])
      assert.equal(await saved(token, turn.conversationId), turn.reply)
    })
  }

  test('a prepared order is described from the server’s own figures', async () => {
    const token = await newUser()
    replies = [ADD, PREPARE, { text: 'I added the', status: 'length' }, { fails: true }]
    const turn = await chat(token, 'order a masala dosa')
    assert.match(turn.reply, /1 × Masala Dosa.*₹302/s)
    assert.doesNotMatch(turn.reply, /I added the/)
    assert.match(turn.reply, /Shall I place this order\?$/)
    assert.equal(await orders(token), 0)
    assert.equal((await chat(token, 'yes', turn.conversationId)).order?.total, '302.00')
  })

  test('nothing is claimed when nothing happened', async () => {
    const token = await newUser()
    replies = [{ text: 'I have added the Masala Dosa. The total', status: 'length' }, { fails: true }]
    const turn = await chat(token, 'order a masala dosa')
    assert.doesNotMatch(turn.reply, /have added/)
    assert.deepEqual(await items(token), [])
  })
})

describe('prices in a reply', () => {
  test('a dish over the limit comes with the exact difference, even if the model leaves it out', async () => {
    replies = [
      { tools: [{ name: 'get_menu', args: { restaurantId: 'R085' } }] },
      { text: 'The closest is Masala Dosa (Large) for ₹272, which comes to ₹302 with delivery. Shall I look for something else?' },
    ]
    assert.match((await chat(await newUser(), 'a masala dosa under ₹300')).reply, /₹302.*₹2 above your ₹300 limit/s)
  })

  test('a named dish that does not fit gets its real price, even if the model never gives it', async () => {
    replies = [
      { tools: [{ name: 'search_restaurants', args: { dishQuery: 'masala dosa', openNow: true, maxTotal: 300 } }] },
      { text: 'No masala dosa is available under ₹300. Would you like something else?' },
    ]
    const token = await newUser()
    assert.match((await chat(token, 'a masala dosa under ₹300')).reply, /₹302.*₹2 above your ₹300 limit/s)
    assert.deepEqual(await items(token), [])
  })

  test('menu prices are not called delivery-inclusive', async () => {
    const menu: Reply = { tools: [{ name: 'get_menu', args: { restaurantId: 'R085' } }] }
    replies = [menu, { text: 'Masala Dosa (Large), ₹272. All prices include the ₹30 delivery fee. Shall I add it?' }]
    const wrong = await chat(await newUser(), 'suggest a dosa')
    assert.doesNotMatch(wrong.reply, /include the ₹30/)
    assert.match(wrong.reply, /₹30 delivery/)
    const right = 'Masala Dosa (Large) comes to ₹302 including delivery. Shall I add it?'
    replies = [menu, { text: right }]
    assert.equal((await chat(await newUser(), 'suggest a dosa')).reply, right)
  })
})
