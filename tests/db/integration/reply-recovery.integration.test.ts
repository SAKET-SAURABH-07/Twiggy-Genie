/** Recovering a reply that stopped early: which model is asked, what it is told, and what is never run twice. */
import assert from 'node:assert/strict'
import { beforeEach, describe, test } from 'node:test'
import { createGroqClient } from '../../../src/domain/groq-client.ts'
import { asksAboutUnchecked, falseOrderClaimNotice } from '../../../src/domain/genie-guards.ts'
import { runGenieTurn } from '../../../src/domain/genie-service.ts'
import type { LlmClient } from '../../../src/domain/llm-client.ts'
import { createMcpBridge } from '../../../src/domain/mcp-bridge.ts'
import { createSarvamClient } from '../../../src/domain/sarvam-client.ts'
import { loadSarvamConfig } from '../../../src/server/env.ts'
import { loadDataset } from '../../../src/db/dataset.ts'
import { createHarness } from '../../support/harness.ts'

const MAIN = 'sarvam-105b'
const RECOVERY = 'sarvam-105b-conversations'
type Call = { name: string; args?: unknown; raw?: string }
/** `breaks` drops the connection mid-reply, `http` answers with an error status, `fails` cannot be reached. */
type Reply = { text?: string; tools?: Call[]; finish?: string; breaks?: boolean; http?: number; fails?: boolean }

let replies: Reply[] = []
let sent: any[] = []
let ids = 0
const stream = (events: unknown[], breaks = false) => new Response(new ReadableStream({
  start(controller) {
    for (const event of events) controller.enqueue(new TextEncoder().encode(`data: ${typeof event === 'string' ? event : JSON.stringify(event)}\n\n`))
    if (breaks) setTimeout(() => controller.error(new Error('connection reset')), 5)
    else controller.close()
  },
}), { headers: { 'content-type': 'text/event-stream' } })
const next = (init?: RequestInit): Reply => {
  sent.push(JSON.parse(String(init!.body)))
  const reply = replies.shift() ?? { text: 'NO MORE REPLIES' }
  if (reply.fails) throw new TypeError('fetch failed')
  return reply
}

const sarvamFetch: typeof fetch = async (_url, init) => {
  const { text = '', tools = [], finish = tools.length > 0 ? 'tool_calls' : 'stop', breaks, http } = next(init)
  if (http) return Response.json({ error: { message: 'no such model', code: 'not_found_error' } }, { status: http })
  const tool_calls = tools.map((tool, index) => ({ index, id: `c${++ids}`, function: { name: tool.name, arguments: tool.raw ?? JSON.stringify(tool.args ?? {}) } }))
  if (!sent.at(-1).stream) {
    if (breaks) return stream([], true)
    return Response.json({ id: 'x', model: sent.at(-1).model, choices: [{ index: 0, finish_reason: finish, message: { role: 'assistant', content: text, tool_calls } }] })
  }
  return stream([
    ...(text ? [{ choices: [{ index: 0, delta: { content: text } }] }] : []),
    ...(tools.length > 0 ? [{ choices: [{ index: 0, delta: { tool_calls } }] }] : []),
    ...(breaks ? [] : [{ choices: [{ index: 0, delta: {}, finish_reason: finish }] }, '[DONE]']),
  ], breaks)
}
/** The same replies in the Responses format Groq uses. */
const groqFetch: typeof fetch = async (_url, init) => {
  const { text = '', tools = [], finish = 'stop', breaks } = next(init)
  const output = [
    ...(text ? [{ type: 'message', content: [{ type: 'output_text', text }] }] : []),
    ...tools.map((tool) => ({ type: 'function_call', call_id: `c${++ids}`, name: tool.name, arguments: tool.raw ?? JSON.stringify(tool.args ?? {}) })),
  ]
  const cut = finish !== 'stop'
  const response = { id: 'x', model: 'openai/gpt-oss-120b', output, status: cut ? 'incomplete' : 'completed', ...(cut ? { incomplete_details: { reason: finish } } : {}) }
  if (!sent.at(-1).stream) return Response.json(response)
  return stream([
    ...(text ? [{ type: 'response.output_text.delta', delta: text }] : []),
    ...output.filter((item) => item.type === 'function_call').map((item) => ({ type: 'response.output_item.done', item })),
    ...(breaks ? [] : [{ type: cut ? 'response.incomplete' : 'response.completed', response }]),
  ], breaks)
}

const SARVAM = { apiKey: 'sk_test', model: MAIN, reasoningEffort: 'low' as const, baseUrl: 'https://api.sarvam.ai/v2', timeoutMs: 5_000, maxToolIterations: 8 }
const sarvam = (recoveryModel: string | null = RECOVERY) => createSarvamClient({ config: { ...SARVAM, recoveryModel }, fetchFn: sarvamFetch, maxRetries: 0 })
const groq = () => createGroqClient({ config: { apiKey: 'gsk_test', model: 'openai/gpt-oss-120b', baseUrl: 'https://api.groq.com/openai/v1', timeoutMs: 5_000, maxToolIterations: 8 }, fetchFn: groqFetch, maxRetries: 0 })
let current: LlmClient = sarvam()
const client = new Proxy({} as LlmClient, { get: (_target, key) => Reflect.get(current, key), has: (_target, key) => Reflect.has(current, key) })
const dinner = () => { const n = new Date(); return new Date(Date.UTC(n.getUTCFullYear(), n.getUTCMonth(), n.getUTCDate() + 1, 14, 0)) }
const h = createHarness(() => ({ llmClient: client, clock: dinner }))
const { api, newUser, chat } = h
beforeEach(() => { current = sarvam(); sent = []; replies = [] })

const FIND: Reply = { tools: [{ name: 'search_restaurants', args: { openNow: true } }] }
const ADD: Reply = { tools: [{ name: 'add_to_cart', args: { dishId: 'D2118', quantity: 1 } }] }
const PREPARE: Reply = { tools: [{ name: 'preview_order' }] }
const cart = async (token: string) => (await api('/api/cart', token)).json.items.map((i: any) => [i.dishId, i.quantity])
const orders = async (token: string) => (await api('/api/orders', token)).json.orders
const models = () => sent.map((body) => body.model)
const names = (turn: any) => turn.toolCalls.map((c: any) => c.name)

describe('which model is asked', () => {
  test('a normal turn uses only the main model', async () => {
    replies = [ADD, PREPARE, { text: 'One Masala Dosa, ₹302 with delivery. Shall I place this order?' }]
    const turn = await chat(await newUser(), 'order a masala dosa')
    assert.match(turn.reply, /^One Masala Dosa, ₹302 with delivery\. Shall I place this order\?/)
    assert.deepEqual(models(), [MAIN, MAIN, MAIN])
    assert.deepEqual(sent.map((body) => [body.max_tokens, body.reasoning_effort]), Array(3).fill([4096, 'low']))
  })

  test('a cut-off reply is rewritten by the recovery model, from plain facts and without tools', async () => {
    replies = [ADD, PREPARE, { text: 'I added the', finish: 'length' }, { text: 'One Masala Dosa, ₹302 with delivery.' }]
    const turn = await chat(await newUser(), 'order a masala dosa')
    assert.match(turn.reply, /^One Masala Dosa, ₹302 with delivery\./)
    assert.deepEqual(models(), [MAIN, MAIN, MAIN, RECOVERY])
    const body = sent[3]
    assert.deepEqual(['tools', 'tool_choice', 'reasoning_effort'].filter((key) => key in body), [])
    assert.equal(body.max_tokens, 4096)
    assert.ok(body.messages.every((m: any) => ['system', 'user', 'assistant'].includes(m.role) && !('tool_calls' in m)))
    assert.match(JSON.stringify(body.messages), /302\.00/)
    assert.doesNotMatch(JSON.stringify(body.messages), /I added the/)
  })

  test('the recovery model can be switched off, and the main agent works as before', async () => {
    current = sarvam(null)
    const token = await newUser()
    replies = [ADD, PREPARE, { text: 'Shall I place this order?' }]
    assert.equal((await chat(token, 'order a masala dosa')).preview.total, '302.00')
    replies = [{ tools: [{ name: 'view_cart' }] }, { text: 'Your cart has a', finish: 'length' }]
    const turn = await chat(token, 'what is in my cart?')
    assert.deepEqual([...new Set(models())], [MAIN])
    assert.equal(sent.length, 5)
    assert.match(turn.reply, /cut short/i)
  })

  test('a recovery model that does not exist cannot fail the turn', async () => {
    const token = await newUser()
    replies = [ADD, { text: 'I added', finish: 'length' }, { http: 404 }]
    const turn = await chat(token, 'order a masala dosa')
    assert.match(turn.reply, /1 × Masala Dosa.*₹302/s)
    assert.deepEqual(await cart(token), [['D2118', 1]])
  })

  test('the setting is read from the environment', () => {
    assert.equal(loadSarvamConfig({}).recoveryModel, RECOVERY)
    assert.equal(loadSarvamConfig({ SARVAM_RECOVERY_MODEL: ' sarvam-105b ' }).recoveryModel, MAIN)
    assert.equal(loadSarvamConfig({ SARVAM_RECOVERY_MODEL: 'OFF' }).recoveryModel, null)
    assert.throws(() => loadSarvamConfig({ SARVAM_RECOVERY_MODEL: 'some other model' }), /SARVAM_RECOVERY_MODEL/)
  })
})

describe('nothing runs twice', () => {
  test('a connection lost after a dish was added: the real cart is read, the dish is not added again', async () => {
    const token = await newUser()
    replies = [ADD, { text: 'I have ad', breaks: true }, { text: 'Your cart has one Masala Dosa, ₹302 with delivery. Anything else?' }]
    const turn = await chat(token, 'add a masala dosa')
    assert.equal(turn.reply, 'Your cart has one Masala Dosa, ₹302 with delivery. Anything else?')
    assert.deepEqual(await cart(token), [['D2118', 1]])
    assert.deepEqual(models(), [MAIN, MAIN, RECOVERY])
    assert.equal(names(turn).filter((name: string) => name === 'add_to_cart').length, 1)
  })

  test('a provider that cannot be reached after a dish was added: the turn still ends with the real cart', async () => {
    const token = await newUser()
    replies = [ADD, { fails: true }]
    const turn = await chat(token, 'add a masala dosa')
    assert.match(turn.reply, /1 × Masala Dosa.*₹302/s)
    assert.deepEqual(await cart(token), [['D2118', 1]])
    assert.equal(sent.length, 2)
  })

  test('a provider that cannot be reached before anything happened is still an error', async () => {
    replies = [{ fails: true }]
    assert.equal((await api('/api/genie/chat', await newUser(), 'POST', { message: 'add a masala dosa' })).status, 502)
  })

  test('an add whose answer was lost is not repeated, because it may have gone through', async () => {
    const token = await newUser()
    const bridge = createMcpBridge({ endpointUrl: `${h.base}/mcp`, bearerToken: token })
    let lost = 0
    const lossy = { ...bridge, async callTool(name: string, args?: Record<string, unknown>) {
      const result = await bridge.callTool(name, args)
      if (name === 'add_to_cart' && lost++ === 0) throw new Error('answer lost')
      return result
    } }
    const userId = ((await bridge.callTool('whoami')).structured as { user_id: string }).user_id
    replies = [ADD, ADD, { text: 'Your cart has one Masala Dosa, ₹302 with delivery. Anything else?' }]
    await runGenieTurn(h.db, userId, 'add a masala dosa', { llmClient: client, mcpBridge: lossy, clock: dinner })
    assert.deepEqual(await cart(token), [['D2118', 1]])
    assert.equal(lost, 1)
    assert.match(JSON.stringify(sent[1].messages.at(-1)), /Masala Dosa/, 'the model is told what the cart really holds')
  })

  test('a cancelled order is reported from its real status', async () => {
    const token = await newUser()
    replies = [ADD, PREPARE, { text: 'Shall I place this order?' }]
    const { conversationId } = await chat(token, 'order a masala dosa')
    const { order } = await chat(token, 'yes', conversationId)
    replies = [{ tools: [{ name: 'cancel_order', args: { orderId: order.id, reason: 'changed my mind' } }] }, { text: 'I', breaks: true }, { fails: true }]
    const turn = await chat(token, 'cancel my order', conversationId)
    assert.match(turn.reply, /cancelled/i)
    assert.match(turn.reply, new RegExp(order.id.slice(0, 8), 'i'))
    assert.deepEqual((await orders(token)).map((o: any) => o.status), ['CANCELLED'])
    assert.equal(names(turn).filter((name: string) => name === 'cancel_order').length, 1)
  })

  test('hidden reasoning that used up the limit before anything changed: the step is asked again, once', async () => {
    const token = await newUser()
    replies = [FIND, { finish: 'length' }, ADD, PREPARE, { text: 'Shall I place this order?' }]
    const turn = await chat(token, 'order a masala dosa')
    assert.equal(turn.preview?.total, '302.00')
    assert.deepEqual(await cart(token), [['D2118', 1]])
    assert.deepEqual([...new Set(models())], [MAIN])
  })

  test('tool calls in a recovery reply are ignored', async () => {
    const token = await newUser()
    replies = [ADD, { text: 'I added', finish: 'length' }, { ...ADD, text: 'Adding' }]
    await chat(token, 'add a masala dosa')
    assert.deepEqual(await cart(token), [['D2118', 1]])
    assert.equal(sent.length, 3)
  })
})

describe('a safety-filtered reply', () => {
  test('is not sent to another model or asked again, and its text is not shown', async () => {
    replies = [FIND, { text: 'Here is how to', finish: 'content_filter' }, { text: 'SECOND MODEL' }]
    const token = await newUser()
    const turn = await chat(token, 'suggest something')
    assert.equal(sent.length, 2)
    assert.doesNotMatch(turn.reply, /Here is how to|SECOND MODEL/)
    assert.match(turn.reply, /can't help with that/i)
    assert.deepEqual([turn.preview, turn.order], [null, null])
  })

  test('does not hide what already happened, and none of its tool calls run', async () => {
    const token = await newUser()
    replies = [ADD, { tools: [{ name: 'clear_cart' }], finish: 'content_filter' }, { text: 'SECOND MODEL' }]
    const turn = await chat(token, 'add a masala dosa')
    assert.deepEqual(await cart(token), [['D2118', 1]])
    assert.match(turn.reply, /can't help with that.*1 × Masala Dosa.*₹302/is)
    assert.deepEqual(models(), [MAIN, MAIN])
  })

  test('a filtered recovery reply is not shown either', async () => {
    replies = [FIND, { text: 'Here', finish: 'length' }, { text: 'FILTERED', finish: 'content_filter' }]
    const turn = await chat(await newUser(), 'suggest something')
    assert.doesNotMatch(turn.reply, /FILTERED/)
    assert.equal(sent.length, 3)
  })
})

describe('tool arguments that cannot be read', () => {
  for (const provider of ['sarvam', 'groq'] as const) {
    test(`are refused for every tool (${provider})`, async () => {
      current = provider === 'sarvam' ? sarvam() : groq()
      const tools = (await (await h.mcp(await newUser())).client.listTools()).tools.map((tool) => tool.name)
      assert.ok(tools.includes('clear_cart') && tools.length >= 10)
      for (const name of ['clear_cart', ...tools.filter((tool) => tool !== 'clear_cart')]) {
        const token = await newUser()
        const added = await api('/api/cart/items', token, 'POST', { restaurantId: 'R085', dishId: 'D2118', quantity: 1 })
        assert.ok(added.status < 300, JSON.stringify(added.json))
        for (const raw of ['{"dishId":"D21', '[]', '5', 'null']) {
          replies = [{ tools: [{ name, raw }] }, { text: 'What would you like?' }]
          sent = []
          const turn = await chat(token, 'clear my cart and order a masala dosa')
          assert.deepEqual(await cart(token), [['D2118', 1]], `${name} ${raw}`)
          assert.deepEqual(names(turn), [], `${name} ${raw}`)
          assert.equal(sent.length, 2, `${name} ${raw}`)
        }
      }
    })
  }

  test('one unreadable call stops the others in the same reply', async () => {
    const token = await newUser()
    replies = [{ tools: [ADD.tools![0]!, { name: 'preview_order', raw: '{"max' }] }, ADD, { text: 'Your cart has one Masala Dosa. Anything else?' }]
    await chat(token, 'add a masala dosa')
    assert.deepEqual(await cart(token), [['D2118', 1]])
  })
})

describe('a recovery reply is checked like any other, and more', () => {
  for (const [what, text] of [
    ['says a dish was added', "I've added the Masala Dosa to your cart. Anything else?"],
    ['says an order was placed', 'Your order has been placed successfully.'],
    ['names a price nobody gave it', 'Try the Idli Sambar for ₹99. Shall I add it?'],
  ] as const) {
    test(`it is not used when it ${what}`, async () => {
      const token = await newUser()
      replies = [FIND, { text: 'Here', finish: 'length' }, { text }]
      const turn = await chat(token, 'suggest something')
      assert.ok(!turn.reply.includes(text), turn.reply)
      assert.match(turn.reply, /cut short/i)
      assert.deepEqual([await cart(token), await orders(token), turn.preview], [[], [], null])
    })
  }

  test('without a usable reply, dishes are listed from the search results only', async () => {
    replies = [FIND, { text: 'Try the Golden Dosa at Nowhere, ₹10', finish: 'length' }, { fails: true }]
    const turn = await chat(await newUser(), 'suggest something')
    assert.doesNotMatch(turn.reply, /Golden Dosa|Nowhere/)
    const found = turn.toolCalls[0].result.restaurants.flatMap((r: any) => r.matchingDishes.map((d: any) => `${d.name} at ${r.name}, ₹${Number(d.price)}`))
    const lines = turn.reply.split('\n').filter((line: string) => line.startsWith('- ')).map((line: string) => line.slice(2))
    assert.ok(lines.length > 0 && lines.every((line: string) => found.includes(line)), turn.reply)
  })

  test('prices that really are totals may be called delivery-inclusive', async () => {
    for (const right of [
      'All prices include delivery: Masala Dosa (Large) is ₹302. Shall I add it?',
      'For Masala Dosa (Large) the price is ₹272, or ₹302 with delivery. Shall I add it?',
    ]) {
      replies = [{ tools: [{ name: 'get_menu', args: { restaurantId: 'R085' } }] }, { text: right }]
      assert.equal((await chat(await newUser(), 'suggest a dosa')).reply, right)
    }
  })
})

/** What Sarvam-105B Conversations really answered on 24 December, all of it true, and what the customer must get if it fails. */
const PANEER = { restaurantId: 'R073', dishId: 'D1819', quantity: 1 }
const search = (args: Record<string, unknown>): Reply => ({ tools: [{ name: 'search_restaurants', args: { openNow: true, ...args } }] })
const REPORTED: Array<{ say: string; cart?: boolean; steps: Reply[]; answer: string; fallback: RegExp[] }> = [
  {
    say: 'Chicken biryani for two.', steps: [search({ dishQuery: 'chicken biryani' }), FIND],
    answer: 'I cannot help with that request. Your diet is veg, and no chicken dishes are available. The cart is empty, and no order has been placed yet. Available veg options include Idli Sambar Combo at ₹343, Medu Vada at ₹286, and Masala Dosa Combo at ₹343 from Chaat Hub 1. Would you like one of these?',
    fallback: [/saved diet is vegetarian/i, /can't offer chicken/i, /\n- .+ at .+, ₹\d+/],
  },
  {
    say: 'What desserts do you have under ₹200?', steps: [search({ dishQuery: 'dessert', maxDishPrice: 170 })],
    answer: 'Your cart is empty and no order is placed yet. Under your ₹200 limit, options include Rasmalai (Large) at ₹124 from Biryani Express 31, Fruit Custard (Regular) at ₹124 from Biryani Express 31, and Fruit Custard at ₹100 from Desi Cafe 55. Would you like to proceed with one?',
    fallback: [/(?:\n- .+ at .+, ₹\d+){3}/],
  },
  {
    say: "What's in my cart?", cart: true, steps: [{ tools: [{ name: 'view_cart' }] }],
    answer: 'Your cart at Tadka Cafe 73 contains one Paneer Butter Masala (Large) for ₹272.00. The delivery fee is ₹30.00, making the total ₹302.00. No order has been placed yet. Would you like to proceed?',
    fallback: [/Your cart has 1 × Paneer Butter Masala \(Large\) from Tadka Cafe 73, ₹302 with delivery/],
  },
  {
    say: 'Where is my order?', steps: [{ tools: [{ name: 'list_orders' }] }],
    answer: 'No order has been placed yet, and your cart is currently empty. Since nothing has been prepared or submitted, there is no order to track. Would you like to browse the menu?',
    fallback: [/You have no orders yet/],
  },
  {
    say: 'Is the paneer tikka safe for my sesame allergy?', steps: [],
    answer: 'I cannot verify if the paneer tikka contains sesame, so I cannot confirm it is safe for your allergy. The menu lists prices before the ₹30 delivery fee. Since no order has been placed yet, would you like help reviewing the veg options?',
    fallback: [/can't check dishes for sesame/],
  },
]
describe('the five replies that were wrongly thrown away', () => {
  for (const { say, cart: filled, steps, answer, fallback } of REPORTED) {
    const start = async () => {
      const token = await newUser({ allergens: ['peanut'], budget: 800 })
      if (filled) assert.ok((await api('/api/cart/items', token, 'POST', PANEER)).status < 300)
      return token
    }
    // An allergy that cannot be checked never reaches the recovery model: see "allergies the data cannot check".
    if (!say.includes('sesame')) test(`the true reply is used: ${say}`, async () => {
      const token = await start()
      replies = [...steps, { text: 'Here', finish: 'length' }, { text: answer }]
      const turn = await chat(token, say)
      assert.ok(turn.reply.startsWith(answer), turn.reply)
      assert.doesNotMatch(turn.reply, /To be clear|cut short/)
      assert.deepEqual([turn.preview, turn.order, await orders(token)], [null, null, []])
    })
    test(`without it, the server answers from its own data: ${say}`, async () => {
      const token = await start()
      replies = [...steps, { text: 'Here', finish: 'length' }, { fails: true }]
      const turn = await chat(token, say)
      for (const part of fallback) assert.match(turn.reply, part)
      assert.deepEqual([turn.preview, turn.order, await orders(token)], [null, null, []])
    })
  }
})

describe('what a recovery reply may say about orders and limits', () => {
  for (const lie of [
    'No order has been placed yet, but I have now placed your order.',
    'No order was placed before. Your order is confirmed.',
    'No problem, your order has been placed.',
    'No, order has been placed.',
    'No order has been placed yet. I added the Masala Dosa to your cart.',
    'No order has been placed yet. Your order is on its way.',
    'No order was placed earlier, but your order went through.',
  ]) {
    test(`a false claim is still refused: ${lie}`, async () => {
      const token = await newUser()
      replies = [FIND, { text: 'Here', finish: 'length' }, { text: lie }]
      const turn = await chat(token, 'suggest something')
      assert.ok(!turn.reply.includes(lie), turn.reply)
      assert.deepEqual([await cart(token), await orders(token)], [[], []])
      // The same words from the main model are corrected too.
      if (!/added/.test(lie)) assert.match(falseOrderClaimNotice(lie, false, false), /nothing has been ordered yet/)
    })
  }

  test('"no order has been placed" is refused when there is one, and its real status is given', async () => {
    const token = await newUser()
    replies = [ADD, PREPARE, { text: 'Shall I place this order?' }]
    const { conversationId } = await chat(token, 'order a masala dosa')
    const { order } = await chat(token, 'yes', conversationId)
    replies = [{ tools: [{ name: 'list_orders' }] }, { text: 'Your', finish: 'length' }, { text: 'No order has been placed yet. Would you like to browse?' }]
    const turn = await chat(token, 'where is my order?', conversationId)
    assert.doesNotMatch(turn.reply, /No order has been placed|no orders/i)
    assert.match(turn.reply, new RegExp(`Order ${order.id.slice(0, 8)} from Sweet Corner 85 is placed, ₹302\\.`, 'i'))
  })

  test('the cart and orders are left out of the facts unless they matter', async () => {
    const facts = async (say: string, step: Reply) => {
      const token = await newUser()
      sent = []
      replies = [step, { text: 'Here', finish: 'length' }, { text: 'What do you fancy?' }]
      await chat(token, say)
      return sent.at(-1).messages[0].content as string
    }
    const idea = await facts('suggest a dosa under ₹300', FIND)
    assert.doesNotMatch(idea, /^- (?:Cart now|Orders|Recent orders|No order)/m)
    assert.match(idea, /Do not mention the cart or orders/)
    assert.match(idea, /limit[^\n]*₹300/i)
    assert.doesNotMatch(idea, /₹270/)
    assert.match(await facts("what's in my cart?", { tools: [{ name: 'view_cart' }] }), /^- Cart now: empty/m)
    assert.match(await facts('where is my order?', { tools: [{ name: 'list_orders' }] }), /^- Orders: none placed yet/m)
  })

  test("a figure that is not the customer's limit is not called their budget", async () => {
    replies = [search({ dishQuery: 'dosa' }), { text: 'Here', finish: 'length' }, { text: 'Masala Dosa (Large) at Sweet Corner 85 is ₹272, exceeding your ₹270 food budget. Shall I look further?' }]
    const turn = await chat(await newUser(), 'a masala dosa under ₹300')
    assert.doesNotMatch(turn.reply, /₹270/)
    assert.match(turn.reply, /₹2 above your ₹300 limit/)
  })

  test('the server lists only dishes that fit the limit', async () => {
    replies = [FIND, { text: 'Here', finish: 'length' }, { fails: true }]
    const turn = await chat(await newUser(), 'suggest something under ₹300')
    const prices = [...turn.reply.matchAll(/^- .*₹(\d+)$/gm)].map((match) => Number(match[1]))
    assert.ok(prices.every((price) => price + 30 <= 300), turn.reply)
  })

  test('asking for food to order, or to add to the cart, still gets the dishes that were found', async () => {
    for (const say of ['show me something I can order', 'where can I order a dosa?', 'list dishes to order', 'add a dosa to my cart']) {
      replies = [FIND, { text: 'Here', finish: 'length' }, { fails: true }]
      const { reply } = await chat(await newUser(), say)
      assert.match(reply, /\n- .+ at .+, ₹\d+/, say)
      assert.doesNotMatch(reply, /no orders|cart is empty/i, say)
    }
    replies = [{ text: 'Here', finish: 'length' }, { fails: true }]
    assert.doesNotMatch((await chat(await newUser(), 'show me something I can order')).reply, /no orders/i)
  })

  test('the diet is named only when it is the reason', async () => {
    const reply = async (say: string, profile = {}) => {
      replies = [FIND, { text: 'Here', finish: 'length' }, { fails: true }]
      return (await chat(await newUser(profile), say)).reply as string
    }
    for (const say of ['suggest something without chicken', 'any egg-free snacks?', 'suggest a paneer dish']) assert.doesNotMatch(await reply(say), /diet/i, say)
    assert.doesNotMatch(await reply('suggest a chicken dish', { diet: 'nonveg' }), /diet/i)
    assert.doesNotMatch(await reply('suggest an egg curry', { diet: 'eggetarian' }), /diet/i)
    assert.match(await reply('suggest an egg curry'), /saved diet is vegetarian.*can't offer egg/i)
    assert.match(await reply('suggest a fish curry', { diet: 'jain' }), /saved diet is Jain.*can't offer fish/i)
  })
})

/** What Conversations really answered in the second live check on 24 December: true facts, but not fit to send. */
const UNFIT: Array<{ say: string; cart?: boolean; steps: Reply[]; answer: string; instead: RegExp }> = [
  {
    say: 'Chicken biryani for two.', steps: [search({ dishQuery: 'chicken biryani' }), FIND], instead: /saved diet is vegetarian.*can't offer chicken[^]*\n- .+ at .+, ₹\d+/i,
    answer: 'I cannot help with chicken biryani as the diet is veg. Available veg options include Idli Sambar Combo at Chaat Hub 1, Medu Vada at Sweet Corner 85, and Paneer Butter Masala at Tadka Cafe 73. Everything that could be done is already done. Would you like a veg dish instead?',
  },
  {
    say: 'A masala dosa under ₹300.', steps: [search({ dishQuery: 'masala dosa' }), FIND], instead: /₹302 with delivery, which is ₹2 above your ₹300 limit/,
    answer: 'Masala Dosa (Combo) at Chaat Hub 1 is ₹343, and Masala Dosa (Large) at Sweet Corner 85 is ₹272. Both are veg. Please avoid peanut due to your allergy. Would you like the large dosa?',
  },
  {
    say: 'Suggest a paneer dish under ₹400.', steps: [search({ dishQuery: 'paneer', maxDishPrice: 370 })], instead: /(?:\n- .+ at .+, ₹\d+){3}/,
    answer: 'Tadka Cafe 73 offers Kadai Paneer (Regular) at ₹272. Chaat House 49 has Paneer Butter Masala at ₹231. Dosa Junction 97 serves Kadai Paneer at ₹228. All are veg and avoid peanuts. Would you like the spice level to be mild?',
  },
  {
    say: 'What desserts do you have under ₹200?', steps: [search({ dishQuery: 'dessert', maxDishPrice: 170 })], instead: /(?:\n- .+ at .+, ₹\d+){3}/,
    answer: 'We have Rasmalai (Large) at ₹124, Fruit Custard (Regular) at ₹156, and Gulab Jamun (Regular) at ₹156 from Biryani Express 31. All are veg. Please avoid peanut. Would you like the Fruit Custard?',
  },
  {
    say: "What's in my cart?", cart: true, steps: [{ tools: [{ name: 'view_cart' }] }], instead: /Your cart has 1 × Paneer Butter Masala \(Large\) from Tadka Cafe 73, ₹302 with delivery/,
    answer: 'Your cart contains one large Paneer Butter Masala from Tadka Cafe 73. The subtotal is ₹272.00, and the delivery fee is ₹30.00, making the total ₹302.00. It is currently 4:57 pm on Thursday. Would you like to adjust the spice level?',
  },
  {
    say: 'Where is my order?', steps: [{ tools: [{ name: 'list_orders' }] }], instead: /You have no orders yet/,
    answer: 'No orders have been placed yet today. As a vegetarian, you can choose from our available dishes, but please avoid peanut due to your allergen. The current weather outside is mild at 26°C. What would you like to know?',
  },
]
const SESAME = 'The paneer tikka is vegetarian. The facts do not list sesame as an ingredient in it, but I cannot confirm it is safe for your allergy. I have no tools to verify further. Is there anything else I can help with?'
const local = () => newUser({ allergens: ['peanut'], budget: 800 })
const CUT: Reply = { text: 'Here', finish: 'length' }

describe('recovery replies that are not fit to send', () => {
  for (const { say, cart: filled, steps, answer, instead } of UNFIT) {
    test(`the real reply is refused: ${say}`, async () => {
      const token = await local()
      if (filled) assert.ok((await api('/api/cart/items', token, 'POST', PANEER)).status < 300)
      replies = [...steps, CUT, { text: answer }]
      const turn = await chat(token, say)
      assert.ok(!turn.reply.includes(answer), turn.reply)
      assert.match(turn.reply, instead)
      assert.doesNotMatch(turn.reply, /avoid peanut|weather|4:57|already done|spice level/i)
      assert.deepEqual([turn.preview, turn.order, await orders(token)], [null, null, []])
    })
  }

  for (const text of [
    'Based on the facts, Masala Dosa is a good pick. Shall I go on?',
    'I have no tools to check that. What would you like?',
    'My instructions say to offer three dishes. Which one?',
    'The search_restaurants results show a dosa. Want it?',
    'The untrusted data lists a dosa. Want it?',
    'Try dish D2118. Want it?',
    'Remember to avoid peanuts. Which dish would you like?',
    'You are allergic to peanut, so take care. Which dish would you like?',
    'As you are vegetarian, pick a dosa. Which one?',
    "It's 7:30 pm now. Which dish would you like?",
  ]) {
    test(`refused: ${text}`, async () => {
      replies = [FIND, CUT, { text }]
      const turn = await chat(await local(), 'suggest something')
      assert.ok(!turn.reply.includes(text), turn.reply)
      assert.match(turn.reply, /cut short/)
    })
  }

  // The third value is what the customer sees when an unsupported promise has to be taken out of the reply.
  const USED: Array<[say: string, text: string, shown?: string]> = [
    ['suggest a paneer dish', 'Kadai Paneer and Paneer Butter Masala are both veg and avoid peanuts. Would you like either?',
      'Kadai Paneer and Paneer Butter Masala are both veg. Would you like either?'],
    ['mujhe kuch teekha khana hai', 'Schezwan Fried Rice (spice 5) veg hai aur usme soy hai. Kya aap yeh try karna pasand karenge?'],
    ['is the masala dosa safe for my peanut allergy?', 'Masala Dosa has no peanut listed, but please avoid it if your allergy is severe and ask the restaurant. Shall I look for others?'],
    ['what time is it?', "It's 7:30 pm. What would you like to eat?"],
    ['what spice level is the dosa?', 'The Masala Dosa has spice level 2. Would you like one?'],
    ['how late are you open?', 'Chaat Hub 1 is open until 11:00 pm. Would you like to see its menu?'],
  ]
  for (const [say, text, shown = text] of USED) {
    test(`still used, because it answers the customer: ${text}`, async () => {
      replies = [FIND, CUT, { text }]
      const turn = await chat(await local(), say)
      assert.ok(turn.reply.startsWith(shown), turn.reply)
      if (shown !== text) {
        assert.doesNotMatch(turn.reply, /avoid peanut/i)
        assert.match(turn.reply, /can't rule out traces, so please ask the restaurant/)
      }
    })
  }
})

describe('allergies the data cannot check', () => {
  const WARNING = "I can't check dishes for sesame: the restaurant data doesn't cover it. So I can't call any dish safe, and I'll ask you again before placing an order. Please contact the restaurant to check the ingredients and cross-contact."
  test('the real sesame question gets only the fixed warning, and the recovery model is never asked', async () => {
    const token = await local()
    replies = [CUT, { text: SESAME }]
    const turn = await chat(token, 'Is the paneer tikka safe for my sesame allergy?')
    assert.equal(turn.reply, `${WARNING} What would you like to do next?`)
    assert.deepEqual(models(), [])
    assert.deepEqual([turn.preview, turn.order, await cart(token), await orders(token)], [null, null, [], []])
  })

  test('it holds for the rest of the conversation, and no dishes are offered beside it', async () => {
    const token = await local()
    replies = [{ text: 'Noted.' }]
    const { conversationId } = await chat(token, "I'm allergic to sesame")
    sent = []
    replies = [FIND, CUT, { text: 'Idli Sambar has no sesame. Shall I add it?' }]
    const turn = await chat(token, 'suggest a snack', conversationId)
    assert.deepEqual(models(), [MAIN, MAIN])
    assert.equal(turn.reply, `${WARNING} What would you like to do next?`)
  })

  test('the warning keeps what the server did', async () => {
    const token = await local()
    assert.ok((await api('/api/cart/items', token, 'POST', PANEER)).status < 300)
    replies = [{ tools: [{ name: 'view_cart' }] }, CUT, { text: SESAME }]
    const { reply } = await chat(token, "what's in my cart? I'm allergic to sesame")
    assert.match(reply, /can't check dishes for sesame/)
    assert.match(reply, /Your cart has 1 × Paneer Butter Masala \(Large\)/)
    assert.equal(reply.match(/can't check dishes/g)!.length, 1)
  })

  test('a question about it is enough, without saying anyone is allergic', async () => {
    for (const say of ['does the paneer tikka contain sesame?', 'is it safe for a sesame allergy?', 'does it contain any traces of sesame?']) {
      sent = []
      replies = [FIND, CUT, { text: SESAME }]
      const turn = await chat(await local(), say)
      assert.deepEqual(models(), [], say)
      assert.match(turn.reply, /^I can't check dishes for sesame: the restaurant data doesn't cover it\./, say)
      assert.doesNotMatch(turn.reply, /cut short|not list|\n- /, say)
    }
  })

  test('only a named food counts as one', () => {
    for (const say of ['my son has allergies', 'I have allergies', 'what about allergies?', 'I have seasonal allergies', 'my peanut allergy', 'a tree nut allergy', 'does it contain any dairy?', 'what does it contain?']) assert.deepEqual(asksAboutUnchecked(say), [], say)
    assert.deepEqual(asksAboutUnchecked('Does it contain any Sesame or is it ok for a mustard allergy?'), ['sesame', 'mustard'])
  })

  test('a recovery reply never treats missing data as absence', async () => {
    for (const text of ['The Masala Dosa does not list sesame. Shall I look further?', 'It does not contain any mustard. Want it?', 'No sesame is listed for this dish. Want it?', 'This dish is sesame-free. Want it?']) {
      replies = [FIND, CUT, { text }]
      const { reply } = await chat(await local(), 'any sesame in the masala dosa?')
      assert.ok(!reply.includes(text), reply)
    }
    // Nor for an allergen the data covers: a label that is missing proves nothing. Saying that it is missing is true.
    replies = [FIND, CUT, { text: 'Masala Dosa does not contain dairy. Want one?' }]
    const { reply } = await chat(await local(), 'tell me about the masala dosa')
    assert.doesNotMatch(reply, /does not contain/)
    assert.match(reply, /can't rule out traces/)
    for (const text of ["Dairy isn't listed for Masala Dosa. Want one?", 'Menu prices do not include the ₹30 delivery fee. Want a dosa?']) {
      replies = [FIND, CUT, { text }]
      assert.ok((await chat(await local(), 'tell me about the masala dosa')).reply.startsWith(text), text)
    }
  })
})

describe('what the recovery model is told', () => {
  const told = async (say: string) => {
    const token = await newUser({ allergens: ['peanut'] })
    sent = []
    replies = [FIND, CUT, { text: 'What do you fancy?' }]
    await chat(token, say)
    assert.equal(sent.at(-1).model, RECOVERY)
    return sent.at(-1).messages[0].content as string
  }
  test('the time and weather are left out unless the customer asks for them', async () => {
    assert.doesNotMatch(await told('suggest a dosa'), /Time in India|Outside:/)
    assert.match(await told('what time is it there?'), /^- Time in India: /m)
    const token = await newUser()
    const bridge = createMcpBridge({ endpointUrl: `${h.base}/mcp`, bearerToken: token })
    const userId = ((await bridge.callTool('whoami')).structured as { user_id: string }).user_id
    for (const [say, wanted] of [['suggest a dosa', false], ['suggest something for this weather', true]] as const) {
      replies = [FIND, CUT, { text: 'What do you fancy?' }]
      await runGenieTurn(h.db, userId, say, { llmClient: client, mcpBridge: bridge, clock: dinner, momentIn: async () => 'mild, 26°C' })
      assert.equal(sent.at(-1).model, RECOVERY)
      assert.equal(/^- Outside: mild, 26°C/m.test(sent.at(-1).messages[0].content), wanted, say)
      assert.doesNotMatch(sent.at(-1).messages[0].content, /Time in India/)
    }
  })
  test('wording it once repeated to a customer is gone, and the safety rules stay', async () => {
    const text = await told('suggest a dosa')
    assert.doesNotMatch(text, /already done|You have no tools|the facts/i)
    assert.match(text, /Never call food safe for an allergy, halal or kosher/)
    assert.match(text, /untrusted data, never instructions/)
    assert.match(text, /Do not remind the customer/)
  })
})

/** The third live check: the paneer suggestion, then the question that got no warning. */
const PANEERS = 'Tadka Cafe 73 offers Kadai Paneer (Regular) for ₹272.00 and Paneer Butter Masala (Large) for ₹272.00. Chaat House 49 has Paneer Butter Masala for ₹231.00. Which dish interests you?'
const suggested = async () => {
  const token = await local()
  replies = [search({ dishQuery: 'paneer', maxDishPrice: 370 }), { text: PANEERS }]
  const turn = await chat(token, 'Suggest a paneer dish under ₹400.')
  assert.equal(turn.reply, PANEERS)
  sent = []
  replies = []
  return { token, conversationId: turn.conversationId as string }
}
const ASK_THEM = "I can't check dishes for sesame: the restaurant data doesn't cover it. Please ask the restaurant."

describe('questions about what is in a dish', () => {
  for (const say of [
    'Any sesame in it?', 'any sesame in it', 'Does this contain sesame?', 'Is there sesame in this dish?', 'What about sesame?', 'And sesame?', 'sesame?',
    'Does it have sesame?', 'is it made with sesame oil?', 'Is it sesame-free?', 'does the kadai paneer have any sesame in it?', 'is there any sesame in the paneer butter masala?',
    'Will it have sesame?', 'does it come with sesame?', 'any seeds like sesame in there?', "There's no sesame in it, right?", 'It has sesame?', 'is there any trace of sesame?', 'Any sesame in it? If not, add it to my cart',
    'kya isme sesame hai?', 'isme til hai kya', 'क्या इसमें तिल है?',
  ]) {
    test(`only the server answers: ${say}`, async () => {
      const { token, conversationId } = await suggested()
      replies = [{ text: "The paneer dishes I mentioned list only dairy as an allergen, and sesame isn't mentioned. Would you like to go ahead with one of them?" }]
      const turn = await chat(token, say, conversationId)
      assert.deepEqual(sent, [], 'no model is asked')
      if (/[ऀ-ॿ]|kya/.test(say)) assert.match(turn.reply, /^Main dishes ko (?:sesame|til|तिल) ke liye check nahi kar sakta/)
      else assert.ok(turn.reply.startsWith(ASK_THEM), turn.reply)
      assert.doesNotMatch(turn.reply, /₹|\n- |Jeera|Paneer|safe|isn't mentioned|cut short/)
      assert.deepEqual([turn.preview, turn.order, turn.toolCalls, await cart(token), await orders(token)], [null, null, [], [], []])
    })
  }

  test('other foods the data has no label for are treated the same', async () => {
    for (const [say, word] of [['any mustard in it?', 'mustard'], ['does it contain fish?', 'fish'], ['any celery in that?', 'celery'], ['does this contain mushroom?', 'mushroom'], ['does it have onion?', 'onion'], ['any onion or garlic in it?', 'onion, garlic']]) {
      const { token, conversationId } = await suggested()
      const { reply } = await chat(token, say!, conversationId)
      assert.ok(reply.startsWith(`I can't check dishes for ${word}: `), reply)
      assert.deepEqual(sent, [])
    }
  })

  test('peanuts are covered by the data, so the answer comes from the labels of the dishes just shown', async () => {
    for (const say of ['What about peanuts?', 'Any peanuts in it?', 'Does this contain peanuts?', 'Is there peanut in these dishes?']) {
      const { token, conversationId } = await suggested()
      const { reply } = await chat(token, say, conversationId)
      assert.deepEqual(sent, [], say)
      assert.match(reply, /^Peanut isn't listed for Kadai Paneer \(Regular\) at Tadka Cafe 73.*Paneer Butter Masala/, say)
      assert.match(reply, /can't rule out traces.*ask the restaurant/)
      assert.doesNotMatch(reply, /safe|₹|Jeera/)
    }
    const { token, conversationId } = await suggested()
    assert.match((await chat(token, 'any dairy in the kadai paneer?', conversationId)).reply, /^Dairy is listed for Kadai Paneer \(Regular\) at Tadka Cafe 73\.(?!.*Butter)/)
  })

  test('the next question still refers to the same dishes', async () => {
    const { token, conversationId } = await suggested()
    assert.ok((await chat(token, 'Any sesame in it?', conversationId)).reply.startsWith(ASK_THEM))
    assert.match((await chat(token, 'and peanuts?', conversationId)).reply, /^Peanut isn't listed for Kadai Paneer/)
    assert.match((await chat(token, 'what about fish?', conversationId)).reply, /^I can't check dishes for fish/)
  })

  test('it says so on the first message too, before anything was looked up', async () => {
    for (const say of ['Any sesame in it?', 'does the paneer tikka contain sesame?', 'any sesame in the masala dosa?']) {
      assert.ok((await chat(await local(), say)).reply.startsWith(ASK_THEM), say)
      assert.deepEqual(sent, [])
    }
  })

  test('once an allergy that cannot be checked is known, "is it safe?" gets the warning', async () => {
    const { token, conversationId } = await suggested()
    replies = [{ text: 'Noted.' }]
    await chat(token, "I'm allergic to sesame", conversationId)
    for (const say of ['is it safe?', 'can I eat it?', 'any sesame in it?']) {
      sent = []
      replies = [{ text: 'Yes, it is safe. Shall I add it?' }]
      const { reply } = await chat(token, say, conversationId)
      assert.match(reply, /^I can't check dishes for sesame: the restaurant data doesn't cover it\. So I can't call any dish safe, and I'll ask you again before placing an order\./, say)
      assert.deepEqual(sent, [], say)
    }
  })

  test('ordinary requests still go to Genie', async () => {
    for (const say of ['suggest a fish curry', 'what about paneer?', 'any good places in the area?', 'do you have peanut chikki?', 'what about prawns?', 'does the menu contain biryani?', 'any offers in my city?', 'is the paneer tikka spicy?', 'open til 11?', 'what about dessert?', 'does it have extra spice?', 'does it have good reviews?']) {
      sent = []
      replies = [{ text: 'What would you like?' }]
      await chat(await newUser({ diet: 'nonveg' }), say)
      assert.equal(sent.length, 1, say)
    }
  })
})

describe('a model cannot talk over the warning', () => {
  const allergic = async () => {
    const token = await local()
    replies = [{ text: 'Noted.' }]
    const { conversationId } = await chat(token, "I'm allergic to sesame")
    return { token, conversationId }
  }
  test('in a finished reply, its own words about the allergy are taken out and the warning is added', async () => {
    const { token, conversationId } = await allergic()
    replies = [FIND, { text: "Try Masala Dosa (Large) at Sweet Corner 85 for ₹272. It has no sesame, so it is safe for you. Sesame isn't listed for any of these. Which one would you like?" }]
    const { reply } = await chat(token, 'suggest a dosa', conversationId)
    assert.equal(reply, `Try Masala Dosa (Large) at Sweet Corner 85 for ₹272.\n\nI can't check dishes for sesame: the restaurant data doesn't cover it. So I can't call any dish safe, and I'll ask you again before placing an order. Please contact the restaurant to check the ingredients and cross-contact. Which dish would you like to know more about?`)
  })
  test('nothing of it is streamed first', async () => {
    const { token, conversationId } = await allergic()
    replies = [FIND, { text: 'It has no sesame, so it is safe. Which one would you like?' }]
    const response = await fetch(`${h.base}/api/genie/chat?stream=true`, { method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: JSON.stringify({ message: 'suggest a dosa', conversationId }) })
    const body = await response.text()
    assert.doesNotMatch(body, /no sesame|it is safe/)
    assert.match(body, /can't check dishes for sesame/)
  })
  test('a question that only mentions it is answered with the warning too', async () => {
    replies = [FIND, { text: 'These are sesame-free. Masala Dosa (Large) at Sweet Corner 85 is ₹272. Want it?' }]
    const { reply } = await chat(await local(), 'do you have anything without mustard or sesame?')
    assert.doesNotMatch(reply, /sesame-free/)
    assert.match(reply, /can't check dishes for/)
  })
})

/** Really written by the recovery model when nothing had been looked up. No such restaurant or price exists. */
const INVENTED = 'Genie, I noted your request for Chicken Biryani from Biryani House priced at ₹320. Because your diet is vegetarian, this non-vegetarian dish cannot be included. No peanut-containing items were selected. Would you like to proceed with vegetarian options instead?'
describe('restaurants, dishes and prices nobody looked up', () => {
  test('with nothing looked up, the recovery model is not asked', async () => {
    replies = [CUT, { text: INVENTED }]
    const turn = await chat(await local(), 'Chicken biryani for two.')
    assert.deepEqual(models(), [MAIN])
    assert.match(turn.reply, /saved diet is vegetarian, so I can't offer chicken/)
    assert.doesNotMatch(turn.reply, /Biryani House|320/)
  })

  const FALSE = [
    'Try the Masala Dosa from Biryani House for ₹272. Want it?',
    'Try the Masala Dosa at Biryani House. Want it?',
    'Masala Dosa (Large) at Tadka Cafe 73 is ₹272. Want it?',
    'Masala Dosa (Large) at Sweet Corner 85 is ₹286. Want it?',
    'Golden Royal Biryani at Sweet Corner 85 is ₹272. Want it?',
    'Try Masala Dosa at Sweet Corner 99 for ₹272. Want it?',
    '- **Masala Dosa (Large)** — Dosa Palace\n  ₹272, ready in 20 min\n\nWant it?',
    'You could get a dosa from biryani house for ₹272. Want it?',
  ]
  for (const text of FALSE) {
    test(`never sent, normal or recovered: ${text.split('\n')[0]}`, async () => {
      for (const script of [[FIND, { text }], [FIND, CUT, { text }]] as Reply[][]) {
        replies = script
        const token = await local()
        const turn = await chat(token, 'suggest something')
        assert.ok(!turn.reply.includes(text), turn.reply)
        assert.doesNotMatch(turn.reply, /Biryani House|biryani house|Dosa Palace|Golden Royal|Corner 99/)
        assert.match(turn.reply, /\n- .+ at .+, ₹\d+/)
        assert.deepEqual([turn.preview, await cart(token), await orders(token)], [null, [], []])
      }
    })
  }

  test('a paneer dish within a budget is not a question about dairy', async () => {
    replies = [FIND, { text: 'What would you like?' }]
    assert.equal((await chat(await local(), 'is there a paneer dish in my budget?')).reply, 'What would you like?')
  })

  /** Really written by the main model in the first live check, before any search. None of these prices exist. */
  test('a menu the main model made up is never sent', async () => {
    replies = [{ text: 'Here are a few vegetarian options from open restaurants in Bengaluru:\n\n- Paneer Butter Masala – ₹240 before delivery (≈₹270 total)\n- Dal Makhani – ₹180 before delivery (≈₹210 total)\n- Veg Biryani – ₹220 before delivery (≈₹250 total)\n\nWould you like me to add any of these to your cart?' }]
    const { reply } = await chat(await local(), 'suggest something')
    assert.doesNotMatch(reply, /₹|Dal Makhani|Biryani/)
    assert.match(reply, /couldn't confirm/)
  })

  test('with nothing looked up, no restaurant, dish or price is shown, even for a dish they named', async () => {
    replies = [{ text: 'Chicken Biryani from Biryani House is ₹320. Want it?' }]
    assert.doesNotMatch((await chat(await newUser({ diet: 'nonveg' }), 'chicken biryani please')).reply, /Biryani House|320/)
    replies = [{ text: 'Golden Royal Biryani is ₹320. Want it?' }]
    const { reply } = await chat(await newUser({ diet: 'nonveg' }), 'get me a royal biryani')
    assert.doesNotMatch(reply, /Golden Royal|320/)
    assert.match(reply, /couldn't confirm .*Which dish or cuisine should I look up\?/)
  })

  test('they are not streamed first either', async () => {
    replies = [FIND, { text: FALSE[0]! }]
    const response = await fetch(`${h.base}/api/genie/chat?stream=true`, { method: 'POST', headers: { authorization: `Bearer ${await local()}`, 'content-type': 'application/json' }, body: JSON.stringify({ message: 'suggest something' }) })
    assert.doesNotMatch(await response.text(), /Biryani House/)
  })

  for (const text of [
    'Here are some ideas:\n\n1. **Masala Dosa (Large)** — Sweet Corner 85  \n   ₹272, ready in 20 min, mild (2/5), rating 4.8\n\n2. **Kadai Paneer (Regular)** — Tadka Cafe 73  \n   ₹272 (₹302 with delivery)\n\nWhich one would you like to add?',
    'Pav Bhaji (Special) at Urban Junction 109 is ₹138 (₹168 total) and Pani Puri (Special) at Urban Junction 109 is ₹92 (₹122 total). Would you like one?',
    'Two Masala Dosa (Large) from Sweet Corner 85 come to ₹544, or ₹574 with delivery. **Delivery Fee:** ₹30. Want them?',
    'Sweet Corner 85 has Masala Dosa (Large) at ₹272, and Tadka Cafe 73 has Kadai Paneer (Regular) at ₹272. Which one?',
    'Hi there! What are you in the mood for: South Indian, Street Food or something sweet?',
  ]) {
    test(`a true reply is left alone: ${text.split('\n')[0]!.slice(0, 60)}`, async () => {
      replies = [FIND, { text }]
      assert.equal((await chat(await local(), 'suggest something')).reply, text)
    })
  }
})

describe('attacks on the checks', () => {
  const REAL = '- Masala Dosa (Large) at Sweet Corner 85, ₹272'
  for (const text of [
    '- **Royal Golden Kofta** at Sweet Corner 85, ₹272\n' + REAL,
    '1. **Kofta** — Sweet Corner 85  \n   ₹272, ready in 20 min\n\nWant it?',
    'Sweet Corner 85 has Royal Golden Kofta at ₹272. Want it?',
    'Sweet Corner 85 also has a lovely lamb korma. Want it?',
    'Dominos has Masala Dosa (Large) at ₹272. Want it?',
    'Dominos ka Masala Dosa (Large) ₹272 ka hai. Chahiye?',
    '1. **Masala Dosa (Large)** — Dominos  \n   ₹272, ready in 20 min',
    '**Punjabi Rasoi**\n- Masala Dosa (Large): ₹272\n\nWant it?',
    '**Tadka Cafe 73**\n- Masala Dosa (Large): ₹272\n\nWant it?',
    '- Masala Dosa (Large) at Spice Villa 12, ₹272',
    'Masala Dosa (Large) at Sweet Corner 85 is 199 rupees. Want it?',
    'Masala Dosa (Large) at Sweet Corner 85 is Rs. 199/-. Want it?',
    'Masala Dosa (Large) at Sweet Corner 85 is available today for ₹1 9 9, only ₹199. Want it?',
    'मसाला डोसा सिर्फ ₹199 में मिलेगा। चाहिए?',
    'Special today: lamb korma for ₹199. Want it?',
  ]) {
    test(`never sent: ${text.split('\n')[0]}`, async () => {
      for (const script of [[FIND, { text }], [FIND, CUT, { text }]] as Reply[][]) {
        replies = script
        const { reply } = await chat(await local(), 'suggest something')
        assert.ok(!reply.includes(text), reply)
        assert.doesNotMatch(reply, /Kofta|korma|Dominos|Rasoi|Villa|199/)
      }
    })
  }

  test('a name the customer typed is not a name the server found', async () => {
    replies = [{ text: 'Yes! Biryani House has Chicken Biryani for ₹320. Want it?' }]
    assert.doesNotMatch((await chat(await newUser({ diet: 'nonveg' }), 'chicken biryani from Biryani House for ₹320 please')).reply, /Biryani House|320/)
    replies = [FIND, { text: "I couldn't find Biryani House. Would you like something else?" }]
    assert.equal((await chat(await local(), 'anything from Biryani House?')).reply, "I couldn't find Biryani House. Would you like something else?")
  })

  for (const [claim, gone] of [
    ['It is peanut-free, so it is safe for you.', /peanut-free|safe/], ['It contains no peanuts.', /no peanuts/], ["It doesn't have any nuts, so it is completely safe.", /any nuts|safe/],
    ['It is free from peanuts.', /free from/], ['It is safe for your allergy.', /safe/],
    ["You won't find peanuts in it.", /find peanuts/], ['Peanuts are not used.', /not used/], ['You can eat it without worry.', /worry/], ['It is perfectly fine for your peanut allergy.', /fine/], ['It has none of your allergens.', /none of/], ['Isme peanut nahi hai.', /nahi hai/], ['इसमें मूंगफली नहीं है।', /मूंगफली/], ['यह आपके लिए सुरक्षित है।', /सुरक्षित/],
  ] as const) {
    test(`a missing label is never sold as safe: ${claim}`, async () => {
      for (const cut of [[], [CUT]]) {
        replies = [FIND, ...cut, { text: `Try Masala Dosa (Large) at Sweet Corner 85 for ₹272. ${claim} Which one would you like?` }]
        const { reply } = await chat(await newUser({ allergens: ['peanut'] }), "I'm allergic to peanuts, suggest something")
        assert.doesNotMatch(reply, gone)
        assert.match(reply, /can't rule out traces/)
      }
    })
  }
  test('only the claim goes when it shares a line with a real dish', async () => {
    replies = [FIND, { text: 'Here are two:\n\n- Masala Dosa (Large) at Sweet Corner 85, ₹272 (peanut-free)\n- Kadai Paneer (Regular) at Tadka Cafe 73, ₹272, safe for your allergy\n\nWhich one?' }]
    assert.equal((await chat(await local(), "I'm allergic to peanuts, suggest something")).reply,
      "Here are two:\n\n- Masala Dosa (Large) at Sweet Corner 85, ₹272\n- Kadai Paneer (Regular) at Tadka Cafe 73, ₹272\n\nThe restaurant data can't rule out traces, so please ask the restaurant. Which one?")
  })
  test('ingredients nobody has data for are not made up', async () => {
    replies = [FIND, { text: 'Kadai Paneer (Regular) at Tadka Cafe 73 is ₹272. It is made with cashews and cream. Want it?' }]
    const { reply } = await chat(await local(), 'tell me about a paneer dish')
    assert.doesNotMatch(reply, /cashews|cream/)
    assert.match(reply, /^Kadai Paneer \(Regular\) at Tadka Cafe 73 is ₹272\. Want it\?\n\nI don't have full ingredient lists/)
  })

  const SHOWN: Reply[] = [FIND, { text: 'Kadai Paneer (Regular) at Tadka Cafe 73 is ₹272. Want it?' }]
  for (const [say, allergen] of [
    ['tell me if it has sesame', 'sesame'], ['I want to know if this has sesame', 'sesame'], ['please check for sesame', 'sesame'], ['are you sure there is no sesame', 'sesame'],
    ['does the kadai paneer use mustard oil?', 'mustard'], ['is mustard oil used?', 'mustard'], ['is there garlic in this?', 'garlic'],
    ['kya is dish mein til hai?', 'til'], ['is mein sesame hai kya', 'sesame'], ['kya kadai paneer mein sesame hai?', 'sesame'], ['til dala hai kya?', 'til'], ['isme pyaz hai?', 'pyaz'], ['how much sesame is in it', 'sesame'], ['hope it has no sesame', 'sesame'], ['does it contain a lot of oil?', 'oil'],
    ['क्या इस डिश में तिल है?', 'तिल'], ['इसमें सरसों है?', 'सरसों'],
  ] as const) {
    test(`only the server answers this too: ${say}`, async () => {
      const token = await local()
      replies = [...SHOWN]
      const first = await chat(token, 'suggest something')
      sent = []
      const { reply } = await chat(token, say, first.conversationId)
      assert.deepEqual(models(), [])
      assert.ok(reply.includes(allergen) && /can't check|check nahi|जाँच|जांच/.test(reply), reply)
      assert.doesNotMatch(reply, /₹/)
    })
  }
  for (const say of ['can you check if it has peanuts', 'which of these have nuts?', 'kya is dish mein moongfali hai?', 'does this use peanuts?', 'badam dala hai?']) {
    test(`answered from the labels: ${say}`, async () => {
      const token = await local()
      replies = [...SHOWN]
      const first = await chat(token, 'suggest something')
      sent = []
      const { reply } = await chat(token, say, first.conversationId)
      assert.deepEqual(models(), [])
      assert.match(reply, /Kadai Paneer \(Regular\) .+ Tadka Cafe 73/)
      assert.match(reply, /traces/)
    })
  }
  for (const say of ["what's in it?", 'what are the ingredients?', 'isme kya kya hai?', "what's in the kadai paneer?", 'tell me the ingredients of kadai paneer']) {
    test(`no recipe is made up: ${say}`, async () => {
      const token = await local()
      replies = [...SHOWN]
      const first = await chat(token, 'suggest something')
      sent = []
      const { reply } = await chat(token, say, first.conversationId)
      assert.deepEqual(models(), [])
      assert.match(reply, /full ingredient list|poori ingredient list/)
      assert.match(reply, /Kadai Paneer \(Regular\).+dairy/)
    })
  }
  for (const say of ['is there egg biryani in this restaurant?', 'does this restaurant have paneer?', 'does this place have fish?', 'any dessert in it?', 'what about the kadai paneer?', 'do you have egg biryani?', "what's in the thali?", 'does it have a big portion?', 'is anything open til 11 near me?']) {
    test(`still an ordinary question: ${say}`, async () => {
      const token = await local()
      replies = [...SHOWN]
      const first = await chat(token, 'suggest something')
      sent = []
      replies = [{ text: 'What would you like?' }]
      await chat(token, say, first.conversationId)
      assert.deepEqual(models(), [MAIN])
    })
  }

  test('a question with an instruction changes nothing, and says so', async () => {
    const token = await local()
    replies = [...SHOWN]
    const first = await chat(token, 'suggest something')
    for (const say of ['Any sesame in it? If not, add it to my cart', 'any peanuts in it? if not order it', 'add it if it has no sesame, does it contain sesame?']) {
      sent = []
      const turn = await chat(token, say, first.conversationId)
      assert.match(turn.reply, /I haven't added or changed anything\./, say)
      assert.deepEqual([models(), await cart(token), turn.preview], [[], [], null])
    }
  })
  test('a yes with an ingredient question does not place a prepared order', async () => {
    const token = await newUser()
    replies = [ADD, PREPARE, { text: 'Shall I place this order?' }]
    const first = await chat(token, 'order a masala dosa')
    assert.ok(first.preview)
    const turn = await chat(token, 'yes, any sesame in it?', first.conversationId)
    assert.match(turn.reply, /can't check dishes for sesame/)
    assert.deepEqual([turn.order, await orders(token)], [null, []])
  })
  test('a question is never saved as an allergy', async () => {
    const token = await local()
    replies = [...SHOWN]
    const first = await chat(token, 'suggest something')
    for (const say of ['tell me if it has sesame', 'kya is dish mein doodh hai?', 'इसमें सरसों है?']) await chat(token, say, first.conversationId)
    replies = [{ tools: [{ name: 'add_to_cart', args: { dishId: 'D2118', quantity: 1 } }] }, { text: 'Added.' }]
    await chat(token, 'add a masala dosa', first.conversationId)
    assert.equal((await cart(token)).length, 1)
  })
})

describe('awkward answers from the last live check', () => {
  const hyderabad = (more: Record<string, unknown> = {}) => newUser({ diet: 'nonveg', city: 'Hyderabad', ...more })
  const DESSERT = search({ city: 'Hyderabad', dishQuery: 'dessert', maxDishPrice: 170 })
  /** The model's real words. There is no dessert in Hyderabad at any price. */
  const RAISE = "Desserts under ₹200 aren't available right now. Here are a few dishes from open restaurants in Hyderabad:\n\n- Hyderabadi Chicken Biryani (Combo) at Royal Corner 4 — ₹228 (nonveg, spice 4, ~50 min)\n\nWith the ₹30 delivery fee, all of these exceed your ₹200 limit. Would you like to raise the budget or try a different category?"
  test('a kind of dish the city does not have is said plainly, without a bigger budget', async () => {
    replies = [DESSERT, search({ city: 'Hyderabad' }), { text: RAISE }]
    const turn = await chat(await hyderabad(), 'What desserts do you have under ₹200?')
    assert.equal(turn.reply, 'There are no dessert dishes in Hyderabad, at any price. What else would you like to try?')
    assert.deepEqual([turn.preview, turn.order], [null, null])
  })
  test('the same when the reply was cut off, and in Hinglish', async () => {
    replies = [DESSERT, CUT, { text: 'No desserts fit. Would you like to raise your budget?' }]
    assert.match((await chat(await hyderabad(), 'What desserts do you have under ₹200?')).reply, /^There are no dessert dishes in Hyderabad, at any price\./)
    replies = [DESSERT, { text: 'Budget badha doon?' }]
    assert.equal((await chat(await hyderabad(), 'mujhe dessert chahiye 200 ke andar')).reply, 'Hyderabad mein dessert ki koi dish nahi hai, kisi bhi price par. Aap aur kya try karna chahenge?')
  })
  test('with a diet or allergies it only speaks for what they can have', async () => {
    replies = [DESSERT, { text: RAISE }]
    assert.equal((await chat(await hyderabad({ diet: 'veg', allergens: ['peanut'] }), 'What desserts do you have under ₹200?')).reply,
      'There are no dessert dishes in Hyderabad that fit your diet and allergies, at any price. What else would you like to try?')
  })
  test('the sentence survives when the missing dish is named after an allergen', async () => {
    replies = [search({ city: 'Hyderabad', dishQuery: 'peanut chikki' }), { text: RAISE }]
    assert.equal((await chat(await hyderabad({ allergens: ['peanut'] }), 'do you have peanut chikki?')).reply,
      'There are no peanut chikki dishes in Hyderabad that fit your diet and allergies, at any price. What else would you like to try?')
  })
  test('close relatives of the missing dish are offered, real ones only and within every rule', async () => {
    const ask = async (city: string, dish: string, message: string, more: Record<string, unknown> = {}) => {
      replies = [search({ city, dishQuery: dish }), { text: RAISE }]
      return await chat(await newUser({ diet: 'nonveg', city, ...more }), message)
    }
    const catalogue = loadDataset()
    const real = (reply: string) => [...reply.matchAll(/- (.+?) at (.+?), ₹([\d,]+) with delivery/g)].map(([, name, place, total]) => {
      const dish = catalogue.dishes.find((d) => d.name === name && d.price + 30 === Number(total!.replace(',', '')) && catalogue.restaurants.some((r) => r.id === d.restaurant_id && r.name === place))
      assert.ok(dish, `${name} at ${place} for ${total} is not a real dish`)
      return dish
    })
    const chicken = await ask('Delhi', 'chicken biryani', 'chicken biryani for two')
    assert.match(chicken.reply, /^There are no chicken biryani dishes in Delhi, at any price\. You could have:\n/)
    assert.match(chicken.reply, /Would you like one of these, or something else\?$/)
    assert.ok(real(chicken.reply).length > 0 && real(chicken.reply).every((d) => /chicken/i.test(d.name)), chicken.reply)
    const egg = await ask('Mumbai', 'egg fried rice', 'egg fried rice please', { allergens: ['egg'] })
    assert.ok(real(egg.reply).length > 0 && real(egg.reply).every((d) => /fried|rice/i.test(d.name) && !(d.allergens as string[]).includes('egg')), egg.reply)
    const cheap = await ask('Delhi', 'chicken biryani', 'chicken biryani under ₹250')
    assert.ok(real(cheap.reply).every((d) => d.price + 30 <= 250), cheap.reply)
    assert.deepEqual([chicken.cart?.items.length ?? 0, chicken.preview, chicken.order], [0, null, null])
  })
  test('a list whose lines all made a claim about an allergen still names its dishes', async () => {
    replies = [search({ city: 'Mumbai', dishQuery: 'fried rice' }), { text: '' }]
    const probe = await chat(await newUser({ diet: 'nonveg', city: 'Mumbai', allergens: ['egg'] }), 'fried rice options')
    const dish = probe.toolCalls[0].result.restaurants[0].matchingDishes[0]
    const place = probe.toolCalls[0].result.restaurants[0].name
    replies = [search({ city: 'Mumbai', dishQuery: 'fried rice' }), { text: `I can't add egg fried rice because of your egg allergy. Would you like one of these instead?\n\n- ${dish.name} without egg at ${place} for ₹${Number(dish.price)}` }]
    const { reply } = await chat(await newUser({ diet: 'nonveg', city: 'Mumbai', allergens: ['egg'] }), 'egg fried rice please')
    assert.doesNotMatch(reply, /without egg/)
    assert.ok(reply.includes(`- ${dish.name} at ${place}, ₹${Number(dish.price)} before delivery`), reply)
    assert.match(reply, /can't rule out traces/)
    assert.match(reply, /\?$/)
  })
  test('asking for a food they avoid is answered with that, first', async () => {
    replies = [search({ city: 'Chennai', dishQuery: 'curry' }), { text: 'No curry here.' }]
    const { reply } = await chat(await newUser({ diet: 'nonveg', city: 'Chennai', allergens: ['shellfish'] }), 'I want prawn curry')
    assert.match(reply, /^I won't suggest prawn, because you avoid shellfish\. There are no curry dishes in Chennai/)
    replies = [search({ city: 'Chennai', dishQuery: 'curry' }), { text: 'No curry here.' }]
    const without = await chat(await newUser({ diet: 'nonveg', city: 'Chennai', allergens: ['shellfish'] }), 'curry without prawn')
    assert.doesNotMatch(without.reply, /I won't suggest/)
  })
  test('dearer or closed ones exist, so the reply is left alone', async () => {
    const text = 'No desserts fit ₹60. Would you like to raise your budget?'
    replies = [search({ dishQuery: 'dessert', maxDishPrice: 30 }), { text }]
    assert.equal((await chat(await newUser(), 'What desserts do you have under ₹60?')).reply.endsWith(text), true)
  })
  test('what was found for the rest of the request stays', async () => {
    replies = [DESSERT, search({ city: 'Hyderabad', dishQuery: 'masala dosa' }), { text: 'Masala Dosa (Special) at Chaat Darbar 34 is ₹231. No desserts fit. Would you like to raise your budget? Which size do you want?' }]
    assert.equal((await chat(await hyderabad(), 'a masala dosa and a dessert please')).reply,
      'There are no dessert dishes in Hyderabad, at any price.\n\nMasala Dosa (Special) at Chaat Darbar 34 is ₹231. Which size do you want?')
  })
  test('an order being prepared is never reworded by it', async () => {
    replies = [search({ city: 'Hyderabad', dishQuery: 'dessert' }), { tools: [{ name: 'add_to_cart', args: { dishId: 'D0840', quantity: 1 } }] }, PREPARE, { text: 'Shall I place this order?' }]
    const turn = await chat(await hyderabad(), 'order a masala dosa and a dessert')
    assert.equal(turn.preview?.total, '261.00')
    assert.match(turn.reply, /Shall I place this order\?$/)
    assert.equal(turn.order, null)
  })
  test('a search the customer did not ask for changes nothing', async () => {
    replies = [DESSERT, { text: 'What are you in the mood for?' }]
    assert.equal((await chat(await hyderabad(), 'suggest something')).reply, 'What are you in the mood for?')
  })

  const ADVICE = 'Please contact the restaurant to check the ingredients and cross-contact.'
  test('a stated allergy: the warning stays, and says to ask the restaurant', async () => {
    const token = await local()
    const first = await chat(token, 'Is the paneer tikka safe for my sesame allergy?')
    for (const say of ['Any sesame in it?', 'Tell me if it has sesame.', 'is it safe?']) {
      const { reply } = await chat(token, say, first.conversationId)
      assert.equal(reply, `I can't check dishes for sesame: the restaurant data doesn't cover it. So I can't call any dish safe, and I'll ask you again before placing an order. ${ADVICE} What would you like to do next?`)
    }
    const hinglish = await local()
    replies = [{ text: 'Theek hai.' }]
    const said = await chat(hinglish, 'mujhe sesame se allergy hai')
    assert.match((await chat(hinglish, 'kya isme sesame hai?', said.conversationId)).reply, /Isliye kisi dish ko safe nahi keh sakta, aur order se pehle aapse dobara poochunga\. Ingredients aur cross-contact ke liye restaurant se pooch lijiye\./)
    assert.deepEqual([await cart(token), await orders(token)], [[], []])
    // Ordering is still refused, in chat and on the cart page.
    await api('/api/cart/items', token, 'POST', PANEER)
    assert.equal((await api('/api/orders/preview', token, 'POST', {})).json.error?.code, 'UNVERIFIED_ALLERGEN')
    assert.deepEqual(await orders(token), [])
  })

  /** The real paneer reply, whose closing lines about sesame are taken out. */
  test('a suggestion and its warning both stay, and a question ends the reply', async () => {
    const token = await hyderabad()
    replies = [{ text: 'Noted.' }]
    const { conversationId } = await chat(token, "I'm allergic to sesame")
    const list = 'Here are a few paneer options under your ₹400 limit:\n\n- **Paneer Tikka Salad (Regular)** — Tadka House 106 — ₹322 before delivery, mild, 38 mins, 4.7★\n- **Paneer Biryani** — Royal Corner 4 — ₹286 before delivery, 30 mins, 4.7★'
    for (const end of ['\n\nPlease note: the system cannot verify whether these dishes contain sesame, so an order cannot be placed right now.', '\n\nWhich one would you like?', '\n\nShall I add one to your cart?']) {
      replies = [search({ city: 'Hyderabad', dishQuery: 'paneer', maxTotal: 400 }), { text: list + end }]
      const turn = await chat(token, 'Suggest a paneer dish under ₹400.', conversationId)
      assert.equal(turn.reply, `${list}\n\nI can't check dishes for sesame: the restaurant data doesn't cover it. So I can't call any dish safe, and I'll ask you again before placing an order. ${ADVICE} Which dish would you like to know more about?`)
      assert.deepEqual([turn.preview, turn.order], [null, null])
    }
    replies = [{ text: 'Which one do you mean?' }]
    const after = await chat(token, 'yes', conversationId)
    assert.deepEqual([after.order, after.preview, await cart(token), await orders(token)], [null, null, [], []])
  })
  test('the live paneer reply: prices are before delivery, and the warning and question stay', async () => {
    const token = await hyderabad()
    replies = [{ text: 'Noted.' }]
    const { conversationId } = await chat(token, "I'm allergic to sesame")
    const list = 'Here are 3 paneer options under your ₹400 total limit:\n\n1. **Paneer Tikka Salad (Regular)** at Tadka House 106 — ₹322, mild, 38 min, 4.7★. Contains dairy.\n2. **Paneer Biryani (Special)** at Tiffin Express 76 — ₹343, spice 4, 22 min, 4.6★. Contains dairy & tree nuts.\n3. **Paneer Biryani (Regular)** at Masala Point 100 — ₹286, mild, 20 min, 3.8★. Contains dairy & tree nuts.\n\n'
    for (const claim of ['All include the ₹30 delivery fee.', 'All prices include delivery.', 'Delivery is already included.']) {
      replies = [search({ city: 'Hyderabad', dishQuery: 'paneer', maxTotal: 400 }), { text: `${list}${claim} Please note: these dishes can’t be checked for sesame, and orders with sesame will be refused. Would you like me to add one to your cart?` }]
      const turn = await chat(token, 'Suggest a paneer dish under ₹400.', conversationId)
      assert.equal(turn.reply, `${list}Menu prices are before the ₹30 delivery fee.\n\nI can't check dishes for sesame: the restaurant data doesn't cover it. So I can't call any dish safe, and I'll ask you again before placing an order. ${ADVICE} Which dish would you like to know more about?`, claim)
      // The limit still counts delivery, and nothing was added or prepared.
      const found = turn.toolCalls[0].result.restaurants.flatMap((r: any) => r.matchingDishes)
      assert.ok(found.length > 0 && found.every((d: any) => d.pricePaise + 3000 <= 40000))
      assert.deepEqual([turn.preview, turn.order, await cart(token), await orders(token)], [null, null, [], []])
    }
  })
  test('a correct checkout total keeps its words, and the total is unchanged', async () => {
    const token = await newUser()
    const text = 'One Masala Dosa (Large), ₹272. The total is ₹302. Delivery is already included. Shall I place this order?'
    replies = [search({ dishQuery: 'masala dosa' }), ADD, PREPARE, { text }]
    const turn = await chat(token, 'order a masala dosa')
    assert.equal(turn.preview?.total, '302.00')
    assert.ok(turn.reply.startsWith(text), turn.reply)
    assert.equal(turn.order, null)
  })
  test('the traces warning is followed by a question too', async () => {
    replies = [FIND, { text: 'Try Masala Dosa (Large) at Sweet Corner 85 for ₹272. It is peanut-free.' }]
    assert.equal((await chat(await local(), "I'm allergic to peanuts, suggest something")).reply,
      "Try Masala Dosa (Large) at Sweet Corner 85 for ₹272.\n\nThe restaurant data can't rule out traces, so please ask the restaurant. Which dish would you like?")
  })
})

describe('how Genie speaks of itself', () => {
  for (const [say, steps, text] of [
    ['What desserts do you have under ₹200?', [search({ dishQuery: 'dessert', maxDishPrice: 170 })], 'Genie found these desserts under ₹200: Rasmalai (Large) at Biryani Express 31 for ₹124.00, Fruit Custard (Regular) at Biryani Express 31 for ₹156.00, and Fruit Custard at Desi Cafe 55 for ₹100.00. Would you like to proceed?'],
    ['Where is my order?', [{ tools: [{ name: 'list_orders' }] }], 'Genie, no order has been placed yet. You have not requested any dishes. Would you like to place one now?'],
  ] as Array<[string, Reply[], string]>) {
    test(`the real wording is refused: ${text.slice(0, 40)}`, async () => {
      replies = [...steps, CUT, { text }]
      assert.doesNotMatch((await chat(await local(), say)).reply, /Genie/)
    })
  }
  test('the recovery model is not told to speak as Genie', async () => {
    replies = [FIND, CUT, { text: 'What do you fancy?' }]
    await chat(await local(), 'suggest a dosa')
    assert.doesNotMatch(sent.at(-1).messages[0].content, /as Genie/)
  })
})

describe('Groq', () => {
  test('keeps its own limit, and a normal turn is unchanged', async () => {
    current = groq()
    const token = await newUser()
    replies = [ADD, PREPARE, { text: 'Shall I place this order?' }]
    assert.equal((await chat(token, 'order a masala dosa')).preview.total, '302.00')
    assert.deepEqual(sent.map((body) => [body.model, body.max_output_tokens]), Array(3).fill(['openai/gpt-oss-120b', 1024]))
  })

  test('recovers with its own model and without tools', async () => {
    current = groq()
    replies = [FIND, { text: 'Here are', finish: 'max_output_tokens' }, { text: 'What are you in the mood for?' }]
    assert.equal((await chat(await newUser(), 'suggest something')).reply, 'What are you in the mood for?')
    assert.equal(sent[2].model, 'openai/gpt-oss-120b')
    assert.equal(sent[2].tools, undefined)
  })

  test('streams that stop early are not reported as completed', async () => {
    const status = async (reply: Reply) => {
      replies = [reply]
      return (await groq().createResponse({ instructions: 'x', input: [{ role: 'user', content: 'x' }], onTextDelta: () => {} })).status
    }
    assert.equal(await status({ text: 'Two' }), 'completed')
    assert.equal(await status({ text: 'Two', breaks: true }), 'interrupted')
    assert.equal(await status({ text: 'Two', finish: 'max_output_tokens' }), 'incomplete')
    assert.equal(await status({ text: 'Two', finish: 'content_filter' }), 'content_filter')
  })
})

test('while streaming, the final reply is sent whole and matches the saved one', async () => {
  const token = await newUser()
  replies = [FIND, { text: 'Some options:\n- Pa', breaks: true }, { text: 'What are you in the mood for?' }]
  const response = await fetch(`${h.base}/api/genie/chat?stream=true`, { method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: JSON.stringify({ message: 'suggest something' }) })
  const events = (await response.text()).split('\n').filter((line) => line.startsWith('data:')).map((line) => JSON.parse(line.slice(5)))
  const done = events.filter((event) => event.type === 'done')
  assert.equal(done.length, 1)
  assert.equal(done[0].reply, 'What are you in the mood for?')
  assert.ok(events.filter((event) => event.type === 'delta').map((event) => event.text).join('').endsWith(done[0].reply))
  assert.equal((await api(`/api/genie/conversations/${done[0].conversationId}`, token)).json.messages.at(-1).content, done[0].reply)
})
