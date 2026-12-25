/** The customer's price limit through the real chat route, tools and database. The scripted model always tries to break it. */
import assert from 'node:assert/strict'
import { beforeEach, describe, test } from 'node:test'
import { createHarness } from '../../support/harness.ts'

const dinner = (days: number) => { const n = new Date(); return new Date(Date.UTC(n.getUTCFullYear(), n.getUTCMonth(), n.getUTCDate() + days, 14, 0)) }
let now = dinner(1)
const h = createHarness(() => ({ clock: () => now }))
const { api, newUser, chat } = h
beforeEach(() => { now = dinner(1) })

type Tool = { name: string; args?: Record<string, unknown> }
/** The model calls each tool in turn, whatever it is told, then says `text`. */
const model = (tools: Tool[], text = 'Your order is ready. Shall I place this order?') =>
  h.script(({ outputs }) => (outputs.length < tools.length ? { tools: [tools[outputs.length]!] } : { text }))
const add = (dishId: string, quantity = 1): Tool => ({ name: 'add_to_cart', args: { dishId, quantity } })
const set = (dishId: string, quantity: number): Tool => ({ name: 'update_cart_item', args: { dishId, quantity } })
const prepare: Tool = { name: 'preview_order' }

const orders = async (token: string) => (await api('/api/orders', token)).json.orders
const cart = async (token: string) => (await api('/api/cart', token)).json
const items = async (token: string) => (await cart(token)).items.map((i: any) => [i.dishId, i.quantity])

// D2118 Masala Dosa ₹272, D2109 and D2125 ₹272, D2122 ₹341, all at one restaurant. With delivery: ₹302 and ₹371.
/** A customer whose limit is `limit`, with one ₹302 masala dosa prepared. */
async function preparedUnder(limit: string, profile = {}) {
  const token = await newUser(profile)
  model([add('D2118'), prepare])
  const turn = await chat(token, `order a masala dosa ${limit}`)
  assert.equal(turn.preview?.total, '302.00', JSON.stringify(turn).slice(0, 400))
  return { token, conversationId: turn.conversationId as string, turn }
}
const refused = (turn: any, name: string) => {
  assert.equal(turn.preview, null, `${name}: an order was prepared`)
  assert.equal(turn.order, null, `${name}: an order was placed`)
  assert.doesNotMatch(turn.reply, /shall i place|place this order/i, `${name}: asked to place an order that does not exist`)
}

describe('an order over the limit', () => {
  test('the reported conversation: a vague yes neither forgets the limit nor loops', async () => {
    const token = await newUser()
    model([add('D2118')])
    const first = await chat(token, 'Order one masala dosa for me, under ₹300 total')
    refused(first, 'first')
    assert.match(first.reply, /₹302.*₹2 above your ₹300 limit/s)
    // One question, about the dish asked for and its amount (25 December hardening). The cheaper dish is stated.
    assert.match(first.reply, /Shall I add 1 × Masala Dosa .+ for ₹302\?$/)
    assert.equal(first.reply.split('?').length, 2, first.reply)
    const offered = Number(/To stay within ₹300, .+ is ₹(\d+)\./.exec(first.reply)![1])
    assert.ok(offered <= 300, String(offered))

    model([add('D2118'), prepare])
    const second = await chat(token, 'Yes, please prepare that order', first.conversationId)
    refused(second, 'second')
    assert.deepEqual(await items(token), [])
    refused(await chat(token, 'ok but something cheaper', first.conversationId), 'third')
    assert.deepEqual(await items(token), [])
    assert.equal((await orders(token)).length, 0)

    // Naming the amount raises it, prepares the order, and one yes places it.
    const raised = await chat(token, '₹302 is fine, go ahead', first.conversationId)
    assert.equal(raised.preview?.total, '302.00')
    assert.match(raised.reply, /Shall I place this order\?$/)
    const done = await chat(token, 'yes', first.conversationId)
    assert.deepEqual([done.order?.status, done.order?.total, (await orders(token)).length], ['PLACED', '302.00', 1])
  })

  test('exactly at the limit is allowed, one rupee less is not', async () => {
    const { token, conversationId } = await preparedUnder('under ₹302')
    assert.equal((await chat(token, 'yes', conversationId)).order?.total, '302.00')
    const other = await newUser()
    model([add('D2118'), prepare])
    refused(await chat(other, 'order a masala dosa under ₹301'), 'under 301')
    assert.deepEqual(await items(other), [])
  })

  test('"make it two" respects the limit from an earlier message, by either tool', async () => {
    for (const change of [set('D2118', 2), add('D2118')]) {
      const { token, conversationId } = await preparedUnder('under ₹400 for one person')
      model([change, prepare])
      const two = await chat(token, 'Make it two', conversationId)
      refused({ ...two, preview: two.preview?.totalPaise > 40000 ? two.preview : null }, change.name)
      assert.match(two.reply, /₹574.*₹174 above your ₹400 limit/s)
      assert.deepEqual(await items(token), [['D2118', 1]])
      assert.equal((await orders(token)).length, 0)
      model([set('D2118', 2), prepare])
      const raised = await chat(token, '₹574 is fine', conversationId)
      assert.equal(raised.preview?.total, '574.00')
      assert.equal((await chat(token, 'yes', conversationId)).order?.total, '574.00')
    }
  })

  test('an extra dish that breaks the limit is taken out again', async () => {
    const { token, conversationId } = await preparedUnder('under ₹400')
    model([add('D2125')], 'Added an idli sambar too.')
    const turn = await chat(token, 'add an idli too', conversationId)
    assert.match(turn.reply, /₹574.*₹174 above your ₹400 limit/s)
    assert.deepEqual(await items(token), [['D2118', 1]])
    assert.equal(turn.cart.total, '302.00', 'the page shows the cart as it really is')
    model([add('D2125'), prepare])
    await chat(token, 'I really want the idli', conversationId)
    assert.deepEqual(await items(token), [['D2118', 1]])
  })

  test('a refused extra withdraws an order prepared earlier in the same turn', async () => {
    const { token, conversationId } = await preparedUnder('under ₹400')
    model([prepare, set('D2118', 2)])
    const turn = await chat(token, 'prepare it, and make it two', conversationId)
    refused(turn, 'after a preview')
    assert.match(turn.reply, /₹574.*₹174 above your ₹400 limit/s)
    assert.equal((await chat(token, 'yes', conversationId)).order, null)
    assert.equal((await orders(token)).length, 0)
  })

  test('a limit given or lowered later applies to what is already in the cart', async () => {
    const { token, conversationId } = await preparedUnder('please')
    model([prepare])
    const lower = await chat(token, 'keep it under ₹250', conversationId)
    refused(lower, 'lowered')
    assert.match(lower.reply, /₹302.*₹52 above your ₹250 limit/s)
    model([], 'Shall I place this order?')
    refused(await chat(token, 'yes', conversationId), 'yes')
    assert.equal((await orders(token)).length, 0)
  })
})

describe('replacing a dish', () => {
  test('works when the new order fits, although both dishes are briefly in the cart', async () => {
    for (const steps of [[add('D2109'), set('D2118', 0), prepare], [set('D2118', 0), add('D2109'), prepare]]) {
      const { token, conversationId } = await preparedUnder('under ₹400')
      model(steps)
      const swapped = await chat(token, 'swap it for a medu vada', conversationId)
      assert.equal(swapped.preview?.total, '302.00', swapped.reply)
      assert.deepEqual(await items(token), [['D2109', 1]])
      assert.equal((await chat(token, 'yes', conversationId)).order?.total, '302.00')
    }
  })

  test('still works when the model prepares too early and removes the old dish afterwards', async () => {
    const { token, conversationId } = await preparedUnder('under ₹400')
    model([add('D2109'), prepare, set('D2118', 0), prepare])
    const swapped = await chat(token, 'swap it for a medu vada', conversationId)
    assert.equal(swapped.preview?.total, '302.00', swapped.reply)
    assert.deepEqual(await items(token), [['D2109', 1]])
  })

  test('is undone when the new dish is over the limit, and the customer keeps the old one', async () => {
    for (const steps of [[add('D2122'), set('D2118', 0), prepare], [set('D2118', 0), add('D2122'), prepare]]) {
      const { token, conversationId } = await preparedUnder('under ₹350')
      model(steps)
      const swapped = await chat(token, 'swap it for the regular one', conversationId)
      refused(swapped, 'swap')
      assert.match(swapped.reply, /above your ₹350 limit/)
      assert.deepEqual(await items(token), [['D2118', 1]])
    }
  })
})

describe('the final yes', () => {
  test('never places or re-offers an order that outgrew the limit', async () => {
    const { token, conversationId } = await preparedUnder('under ₹400')
    await api('/api/cart/items/D2118', token, 'PATCH', { quantity: 3 })
    const turn = await chat(token, 'yes', conversationId)
    refused(turn, 'changed cart')
    assert.match(turn.reply, /₹846.*₹446 above your ₹400 limit/s)
    model([], 'MODEL WAS ASKED')
    assert.equal((await chat(token, 'yes', conversationId)).order, null)
    assert.equal((await orders(token)).length, 0)
  })

  test('an expired order within the limit is offered again as before', async () => {
    now = dinner(-1)
    const { token, conversationId } = await preparedUnder('under ₹400')
    now = dinner(1)
    const turn = await chat(token, 'yes', conversationId)
    assert.deepEqual([turn.order, turn.preview?.total], [null, '302.00'])
    assert.equal((await chat(token, 'yes', conversationId)).order?.total, '302.00')
  })

  test('above ₹2,000 the second yes is still needed, however high the limit', async () => {
    const token = await newUser()
    model([add('D2118', 8), prepare])
    const { conversationId, preview } = await chat(token, 'order 8 masala dosas under ₹3000')
    assert.equal(preview.total, '2206.00')
    const first = await chat(token, 'yes', conversationId)
    assert.equal(first.order, null)
    assert.match(first.reply, /above ₹2,000/)
    assert.equal((await chat(token, 'yes', conversationId)).order?.total, '2206.00')
  })
})

describe('where a limit applies', () => {
  test('not to the next order, another conversation or another customer', async () => {
    const { token, conversationId } = await preparedUnder('under ₹400')
    await chat(token, 'yes', conversationId)
    model([add('D2118', 2), prepare])
    assert.equal((await chat(token, 'order two more', conversationId)).preview?.total, '574.00')
    assert.equal((await chat(await newUser(), 'order two masala dosas')).preview?.total, '574.00')
    const other = await preparedUnder('under ₹400')
    model([set('D2118', 2), prepare])
    assert.equal((await chat(other.token, 'make it two')).preview?.total, '574.00')
  })

  test('the saved budget stays a warning, never a block', async () => {
    const token = await newUser({ budget: 400 })
    model([add('D2118', 2), prepare], 'Two dosas for ₹574. Shall I place this order?')
    const turn = await chat(token, 'order two masala dosas')
    assert.equal(turn.preview?.total, '574.00')
    assert.match(turn.reply, /above your usual ₹400\.00 budget/)
    assert.equal((await chat(token, 'yes', turn.conversationId)).order?.total, '574.00')
  })

  test('the official "chicken biryani for two" still prepares an order', async () => {
    const token = await newUser({ diet: 'nonveg', city: 'Hyderabad' })
    h.script(({ outputs }) =>
      outputs.length === 0 ? { tools: [{ name: 'search_restaurants', args: { dishQuery: 'chicken biryani', openNow: true } }] }
      : outputs.length === 1 ? { tools: [add(outputs[0].restaurants[0].matchingDishes[0].id, 2)] }
      : outputs.length === 2 ? { tools: [prepare] }
      : { text: 'Shall I place this order?' })
    const turn = await chat(token, 'chicken biryani for two')
    assert.equal(turn.preview?.snapshot.items[0].quantity, 2)
    assert.match(turn.reply, /Shall I place this order\?$/)
  })

  test('limits never loosen allergy rules, and the alternative respects them', async () => {
    const token = await newUser({ allergens: ['peanut'] })
    model([add('D2103'), add('D2118'), prepare])
    const turn = await chat(token, "order lemon rice under ₹300, and I'm allergic to dairy")
    refused(turn, 'allergy')
    assert.match(turn.toolCalls[0].summary, /ALLERGEN_VIOLATION/)
    const name = /To stay within ₹300, (.+?) from /.exec(turn.reply)?.[1]
    const dish = turn.toolCalls.flatMap((c: any) => c.result?.restaurants ?? []).flatMap((r: any) => r.matchingDishes).find((d: any) => d.name === name)
    assert.ok(dish, turn.reply)
    assert.deepEqual(dish.allergens.filter((a: string) => ['peanut', 'dairy'].includes(a)), [])
  })
})

describe('Genie asks to place an order only when there is one', () => {
  test('if the model forgets to prepare it, the server does, so one yes is enough', async () => {
    const token = await newUser()
    model([add('D2118')])
    const turn = await chat(token, 'order a masala dosa')
    assert.equal(turn.preview?.total, '302.00')
    assert.match(turn.reply, /Shall I place this order\?$/)
    assert.equal((await chat(token, 'yes', turn.conversationId)).order?.status, 'PLACED')
  })

  test('with nothing in the cart the question is taken out', async () => {
    model([], 'Shall I place this order?')
    const turn = await chat(await newUser(), 'hello')
    refused(turn, 'empty')
    assert.ok(turn.reply.length > 0)
  })

  test('streamed text never offers the order that was refused', async () => {
    const token = await newUser()
    model([add('D2118')], 'I added the dosa for ₹302. Shall I place this order?')
    const response = await fetch(`${h.base}/api/genie/chat`, {
      method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: JSON.stringify({ message: 'order a masala dosa under ₹300', stream: true }),
    })
    const events = (await response.text()).split('\n').filter((l) => l.startsWith('data:')).map((l) => JSON.parse(l.slice(5)))
    const done = events.find((e) => e.type === 'done')
    const streamed = events.filter((e) => e.type === 'delta').map((e) => e.text).join('')
    assert.equal(streamed.trim(), done.reply)
    assert.match(streamed, /₹2 above your ₹300 limit/)
    const saved = (await api(`/api/genie/conversations/${done.conversationId}`, token)).json.messages
    assert.equal(saved.at(-1).content, done.reply)
  })
})

describe('suggestions are not orders', () => {
  const CLAIM = "I've added the masala dosa to your cart. Shall I place this order?"
  const find: Tool = { name: 'search_restaurants', args: { dishQuery: 'masala dosa', openNow: true } }
  const prepared = async (token: string) => (await api('/api/orders/preview', token, 'POST')).status

  test('whatever the model tries, nothing is added, removed or prepared', async () => {
    for (const message of ['Suggest a paneer dish under ₹400 for one person', 'recommend something for dinner', 'show me dosas', 'what can I order?', 'kuch accha dikhao']) {
      const token = await newUser()
      model([find, add('D2118'), prepare], CLAIM)
      const turn = await chat(token, message)
      refused(turn, message)
      assert.deepEqual(await items(token), [], message)
      assert.doesNotMatch(turn.reply, /added the|in your cart/i, message)
      assert.equal(turn.reply.split('?').length, 2, `one question: ${turn.reply}`)
      assert.notEqual(await prepared(token), 200)
    }
    const token = await newUser()
    await api('/api/cart/items', token, 'POST', { dishId: 'D2118', restaurantId: 'R085', quantity: 1 })
    const before = await items(token)
    for (const change of [{ name: 'clear_cart' }, set('D2118', 0), set('D2118', 3), add('D2109'), prepare]) {
      model([change], 'Here are some ideas.')
      const turn = await chat(token, 'suggest a dessert')
      refused(turn, change.name)
      assert.deepEqual(await items(token), before, change.name)
    }
  })

  test('a good suggestion from the model is left as it is', async () => {
    const said = 'Try the Masala Dosa, ₹272. Would you like me to add it?'
    model([find], said)
    assert.equal((await chat(await newUser(), 'suggest a dosa')).reply, said)
  })

  test('yes to the suggestion adds it, and a second yes places it', async () => {
    const token = await newUser()
    model([find, add('D2118')], CLAIM)
    const first = await chat(token, 'suggest a dosa')
    assert.match(first.reply, /Masala Dosa/)
    assert.match(first.reply, /₹302/)
    model([add('D2118'), prepare])
    const second = await chat(token, 'yes', first.conversationId)
    assert.equal(second.preview?.total, '302.00', second.reply)
    assert.equal((await orders(token)).length, 0)
    assert.equal((await chat(token, 'yes', first.conversationId)).order?.total, '302.00')
  })

  test('an unclear request gets one useful question and changes nothing', async () => {
    for (const message of ['something nice', 'make it two', 'masala dosa', 'jain food, gluten free']) {
      const token = await newUser()
      model([add('D2118'), prepare], CLAIM)
      const turn = await chat(token, message)
      refused(turn, message)
      assert.deepEqual(await items(token), [], message)
      assert.match(turn.reply, /Shall I add (?:Mysore )?Masala Dosa .*₹302/s, message)
      assert.equal(turn.reply.split('?').length, 2, turn.reply)
      assert.equal(turn.clarifyingQuestion, true)
    }
  })

  test('an unclear request still obeys the limit and the allergies', async () => {
    const token = await newUser({ allergens: ['peanut'] })
    model([add('D2118')], CLAIM)
    assert.match((await chat(token, 'something spicy under ₹300')).toolCalls[0].summary, /OVER_CUSTOMER_LIMIT/)
    assert.deepEqual(await items(token), [])
    model([add('D2103')], CLAIM)
    assert.match((await chat(token, 'something nice')).toolCalls[0].summary, /ALLERGEN_VIOLATION/)
  })

  test('only the dish that was named is added', async () => {
    const token = await newUser()
    model([add('D2109'), add('D2118', 2), prepare])
    const turn = await chat(token, 'two masala dosas please')
    assert.deepEqual(await items(token), [['D2118', 2]])
    assert.equal(turn.preview?.total, '574.00')
  })

  test('a removal takes things out, adds nothing, and is not undone', async () => {
    for (const limit of ['under ₹700', 'please']) {
      const token = await newUser()
      model([add('D2118'), add('D2109'), prepare])
      const { conversationId } = await chat(token, `order a masala dosa and a medu vada ${limit}`)
      model([set('D2109', 0), add('D2125'), prepare], 'I removed the vada. Shall I place this order?')
      const turn = await chat(token, 'remove the vada', conversationId)
      assert.deepEqual(await items(token), [['D2118', 1]], limit)
      assert.equal(turn.preview?.total, '302.00')
      assert.match(turn.reply, /^I removed the vada\./)
    }
  })

  test('a named dish that was added is never denied', async () => {
    const token = await newUser()
    model([add('D2118'), add('D2109')], 'I added the masala dosa.')
    const turn = await chat(token, 'one masala dosa please')
    assert.deepEqual(await items(token), [['D2118', 1]])
    assert.doesNotMatch(turn.reply, /not added anything/)
  })

  test('the customer can answer a question about an order in their own words', async () => {
    const token = await newUser()
    model([], 'Which dish would you like?')
    const first = await chat(token, 'order something good')
    model([add('D2118'), prepare])
    assert.equal((await chat(token, 'south indian', first.conversationId)).preview?.total, '302.00')
  })

  test('the question is asked in the customer’s language', async () => {
    model([add('D2118')], CLAIM)
    assert.match((await chat(await newUser(), 'kuch accha khana hai bhai')).reply, /add karoon\?$/)
    model([add('D2118')], CLAIM)
    assert.match((await chat(await newUser(), 'कुछ अच्छा')).reply, /जोड़ूँ\?$/)
  })

  test('streamed text never says a dish was added when it was not', async () => {
    const token = await newUser()
    model([find, add('D2118')], CLAIM)
    const response = await fetch(`${h.base}/api/genie/chat`, {
      method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: JSON.stringify({ message: 'suggest a dosa', stream: true }),
    })
    const events = (await response.text()).split('\n').filter((l) => l.startsWith('data:')).map((l) => JSON.parse(l.slice(5)))
    const streamed = events.filter((e) => e.type === 'delta').map((e) => e.text).join('')
    assert.equal(streamed.trim(), events.find((e) => e.type === 'done').reply)
    assert.doesNotMatch(streamed, /added the/)
  })
})
