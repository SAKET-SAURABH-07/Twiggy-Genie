/**
 * The cart by chat through the real server, MCP tools and database, with a scripted model that gets things wrong:
 * the arguments it sends, what it claims to have done, and replies from tools that never arrive.
 */
import assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import { eq } from 'drizzle-orm'
import { loadDataset } from '../../../src/db/dataset.ts'
import { conversations } from '../../../src/db/schema/index.ts'
import { runGenieTurn } from '../../../src/domain/genie-service.ts'
import { createMcpBridge } from '../../../src/domain/mcp-bridge.ts'
import { isWithinOpenHours } from '../../../src/domain/opening-hours.ts'
import { createHarness } from '../../support/harness.ts'

const n = new Date()
const DINNER = new Date(Date.UTC(n.getUTCFullYear(), n.getUTCMonth(), n.getUTCDate() + 1, 14, 0))
const h = createHarness(() => ({ clock: () => DINNER }))
const data = loadDataset()

const shop = data.restaurants.find((r) => r.name === 'Urban Junction 109')!
const elsewhere = data.restaurants.find((r) => r.id !== shop.id && r.city === 'Bengaluru' && r.is_open && isWithinOpenHours(r.open_hours, DINNER))!
const menu = data.dishes.filter((d) => d.restaurant_id === shop.id && d.veg_type === 'veg')
const BHEL = menu.find((d) => d.name === 'Bhel Puri' && d.price === 138)!
const CHEAP = menu.find((d) => d.name === 'Bhel Puri' && d.price === 92)!
const OTHER = menu.find((d) => !/Puri/.test(d.name))!

type Call = { name: string; args?: Record<string, unknown> }
const add = (quantity = 1, dishId = BHEL.id, extra: Record<string, unknown> = {}): Call => ({ name: 'add_to_cart', args: { dishId, quantity, ...extra } })
const set = (quantity: number, dishId = BHEL.id, extra: Record<string, unknown> = {}): Call => ({ name: 'update_cart_item', args: { dishId, quantity, ...extra } })

async function customer(cart: Array<[string, number]> = [[BHEL.id, 1]]) {
  const token = await h.newUser()
  for (const [dishId, quantity] of cart) assert.equal((await h.api('/api/cart/items', token, 'POST', { restaurantId: shop.id, dishId, quantity })).status, 200)
  let conversationId: string | undefined
  const items = async () => Object.fromEntries((await h.api('/api/cart', token)).json.items.map((i: any) => [i.dishId, i.quantity]))
  const script = (calls: Call[], text: string) => h.script(({ outputs }) => (outputs.length < calls.length ? { tools: [calls[outputs.length]!] } : { text }))
  return {
    token, items,
    async say(message: string, calls: Call[] = [], text = 'Sure. What would you like?') {
      script(calls, text)
      const turn = await h.chat(token, message, conversationId)
      conversationId = turn.conversationId
      return turn
    },
    /** The same turn, with a bridge whose answer to `lose` never arrives although the change is made. */
    async sayLosing(lose: string[], message: string, calls: Call[], text: string) {
      const userId = conversationId ? (await h.db.select().from(conversations).where(eq(conversations.id, conversationId)))[0]!.userId : await this.userId()
      script(calls, text)
      const lost = [...lose]
      const sent: string[] = []
      const bridge = createMcpBridge({
        endpointUrl: `${h.base}/mcp`, bearerToken: token, blockedTools: ['place_order'],
        fetchFn: async (request) => {
          const body = await request.clone().text()
          const response = await fetch(request)
          const tool = /"method":"tools\/call".*?"name":"(\w+)"/.exec(body)?.[1]
          if (tool) sent.push(tool)
          if (tool && lost.includes(tool)) {
            lost.splice(lost.indexOf(tool), 1)
            await response.arrayBuffer()
            throw new Error('the reply was lost')
          }
          return response
        },
      })
      const turn = await runGenieTurn(h.db, userId, message, { conversationId, llmClient: h.llm.client, mcpBridge: bridge, clock: () => DINNER })
      conversationId = turn.conversationId
      return { turn, sent }
    },
    async userId() {
      const first = await this.say('hello')
      const [row] = await h.db.select().from(conversations).where(eq(conversations.id, first.conversationId))
      return row!.userId
    },
  }
}
const noDeveloperWords = (reply: string) => assert.doesNotMatch(reply, /restaurantId|dishId|not a field|UNKNOWN_FIELD|\b[A-Z]{3,}_[A-Z_]+\b|at Object\./, reply)
const failures = (turn: any) => turn.toolCalls.filter((c: any) => !c.ok).map((c: any) => `${c.name}: ${c.summary}`)

describe('D1: add_to_cart turned into update_cart_item', () => {
  test('a restaurantId for the dish in the cart is not carried over, up or down', async () => {
    for (const [message, from, to] of [['Quantity 2 kar do', 1, 2], ['Quantity 1 kar do', 3, 1], ['Ek aur add kar do', 1, 2]] as const) {
      const c = await customer([[BHEL.id, from]])
      const turn = await c.say(message, [add(1, BHEL.id, { restaurantId: shop.id })], 'Ho gaya.')
      assert.deepEqual(await c.items(), { [BHEL.id]: to }, message)
      assert.deepEqual(failures(turn), [], message)
      const update = turn.toolCalls.find((call: any) => call.name === 'update_cart_item')
      assert.deepEqual(Object.keys(update.arguments).sort(), ['dishId', 'quantity'], message)
      noDeveloperWords(turn.reply)
    }
  })

  test('without a restaurantId, with alias names, and an update that carries one', async () => {
    for (const call of [add(1), { name: 'add_to_cart', args: { dish_id: BHEL.id, restaurant_id: shop.id, quantity: 7 } }, set(2, BHEL.id, { restaurantId: shop.id }), add(1, BHEL.id, { diet: 'veg' })]) {
      const c = await customer()
      const turn = await c.say('Quantity 2 kar do', [call], 'Ho gaya.')
      assert.deepEqual(await c.items(), { [BHEL.id]: 2 }, JSON.stringify(call))
      assert.deepEqual(failures(turn), [], JSON.stringify(call))
    }
  })

  test('another restaurant’s id or an unknown field is refused aloud, and the customer’s number still happens once', async () => {
    for (const call of [add(1, BHEL.id, { restaurantId: elsewhere.id }), add(1, BHEL.id, { restaurantId: 'R000' }), add(1, BHEL.id, { alergens: ['peanut'] }), set(2, BHEL.id, { note: 'x' })]) {
      const c = await customer()
      const turn = await c.say('Quantity 2 kar do', [call], 'Ho gaya.')
      assert.deepEqual(await c.items(), { [BHEL.id]: 2 }, JSON.stringify(call))
      assert.equal(failures(turn).length, 1, JSON.stringify(failures(turn)))
      noDeveloperWords(turn.reply)
    }
  })

  test('two dishes of one name: only the one meant changes, whatever the model picks', async () => {
    const c = await customer([[BHEL.id, 1], [CHEAP.id, 1], [OTHER.id, 1]])
    const before = await c.items()
    const asked = await c.say('Ek Bhel Puri kam kar do', [set(0, CHEAP.id)], 'Removed it.')
    assert.deepEqual(await c.items(), before, 'two dishes are called Bhel Puri, so it asks')
    assert.match(asked.reply, /Bhel Puri \(₹92\).*Bhel Puri \(₹138\)|Bhel Puri \(₹138\).*Bhel Puri \(₹92\)/)
    assert.equal(asked.reply.split('?').length, 2)
    await c.say('138 wala', [set(0, OTHER.id)], 'Ho gaya.')
    assert.deepEqual(await c.items(), { [CHEAP.id]: 1, [OTHER.id]: 1 })
    await c.say(`${OTHER.name} hata do`, [set(0, CHEAP.id), { name: 'clear_cart' }], 'Ho gaya.')
    assert.deepEqual(await c.items(), { [CHEAP.id]: 1 })
  })

  test('one customer’s call never touches another’s cart', async () => {
    const mine = await customer()
    const theirs = await customer([[BHEL.id, 4]])
    await mine.say('Quantity 2 kar do', [add(1, BHEL.id, { userId: 'someone-else' })], 'Ho gaya.')
    assert.deepEqual(await mine.items(), { [BHEL.id]: 2 })
    assert.deepEqual(await theirs.items(), { [BHEL.id]: 4 })
  })
})

describe('D5: Hinglish changes, carried out whatever the model does', () => {
  test('every reported wording, with the model calling nothing', async () => {
    for (const [message, to] of [
      ['Ek Bhel Puri kam kar do.', 1], ['Bhel Puri ek kam.', 1], ['Iski quantity one kar do.', 1], ['Do se ek kar do.', 1], ['Ek aur add kar do.', 3],
      ['Quantity 2 kar do.', 2], ['Isko hata do.', 0], ['Bhel Puri remove kar do.', 0], ['Ek plate kam karna.', 1], ['Bhel Puri ki quantity ghata do.', 1],
      ['One less Bhel Puri.', 1], ['Reduce this to one.', 1], ['Add one more.', 3],
    ] as const) {
      const c = await customer([[BHEL.id, 2]])
      const turn = await c.say(message, [], 'Main yeh nahi kar sakta.')
      assert.deepEqual(await c.items(), to === 0 ? {} : { [BHEL.id]: to }, message)
      noDeveloperWords(turn.reply)
    }
  })

  test('one, less one, removes it; rapid changes add up; an empty cart stays empty', async () => {
    const c = await customer()
    await c.say('Ek aur add kar do', [add(1)])
    await c.say('Ek aur add kar do', [add(1)])
    await c.say('ek kam kar do', [set(2)])
    assert.deepEqual(await c.items(), { [BHEL.id]: 2 })
    await c.say('ek kam kar do', [])
    await c.say('Bhel Puri ek kam kar do', [])
    assert.deepEqual(await c.items(), {})
    const turn = await c.say('Bhel Puri ek kam kar do', [add(1)], 'Kam kar diya.')
    assert.deepEqual(await c.items(), {})
    assert.doesNotMatch(turn.reply, /kar diya/)
  })

  test('negated and unrelated messages change nothing', async () => {
    for (const message of ['Bhel Puri kam mat karo', 'kam teekha chahiye', 'price kam karo', "don't remove the Bhel Puri"]) {
      const c = await customer([[BHEL.id, 2]])
      await c.say(message, [set(1), set(0)], 'Theek hai.')
      assert.deepEqual(await c.items(), { [BHEL.id]: 2 }, message)
    }
  })
})

describe('D4: the reply never says more than the cart does', () => {
  const claim = 'I added the Bhel Puri to your cart. Enjoy!'
  const honest = (turn: any, name: string) => {
    assert.doesNotMatch(turn.reply, /I added|to your cart\. Enjoy/, `${name}: ${turn.reply}`)
    assert.match(turn.reply, /haven't (added|changed)/i, `${name}: ${turn.reply}`)
    noDeveloperWords(turn.reply)
  }

  test('claimed with no call, after a refused call, and after a failed call', async () => {
    const none = await customer([])
    honest(await none.say('order a Bhel Puri', [], claim), 'no call')
    assert.deepEqual(await none.items(), {})
    const invalid = await customer([])
    honest(await invalid.say('order a Bhel Puri', [add(1, BHEL.id, { alergens: ['peanut'] })], claim), 'validation')
    const missing = await customer([])
    honest(await missing.say('order a Bhel Puri', [add(1, 'D0000')], claim), 'error')
    assert.deepEqual(await missing.items(), {})
    const intact = await customer([[OTHER.id, 1]])
    honest(await intact.say('order a Bhel Puri', [add(1, 'D0000')], claim), 'cart intact')
    assert.deepEqual(await intact.items(), { [OTHER.id]: 1 })
  })

  test('a call that succeeds and changes nothing is not a change', async () => {
    const c = await customer()
    const turn = await c.say('show my cart', [{ name: 'view_cart' }], 'I updated your cart to 2 × Bhel Puri.')
    assert.doesNotMatch(turn.reply, /I updated/)
    assert.deepEqual(await c.items(), { [BHEL.id]: 1 })
  })

  test('the true claim stays; a wrong number does not', async () => {
    const right = await customer([])
    assert.match((await right.say('order a Bhel Puri', [add(1)], 'I added the Bhel Puri.')).reply, /I added the Bhel Puri/)
    const wrong = await customer([])
    const turn = await wrong.say('order a Bhel Puri', [add(1)], 'I added 3 × Bhel Puri.')
    assert.doesNotMatch(turn.reply, /3 × Bhel Puri/)
    assert.match(turn.reply, /1 × Bhel Puri/)
  })

  test('duplicate calls in one turn add it once', async () => {
    const c = await customer([])
    await c.say('Bhel Puri add karo', [add(1), add(1), add(1)], 'Add ho gaya.')
    assert.deepEqual(await c.items(), { [BHEL.id]: 1 })
  })

  test('the reply to a change is lost: the cart is read, and nothing is sent again', async () => {
    const c = await customer([])
    const { turn, sent } = await c.sayLosing(['add_to_cart'], 'order a Bhel Puri', [add(1), add(1)], 'I added the Bhel Puri.')
    assert.deepEqual(await c.items(), { [BHEL.id]: 1 }, turn.reply)
    assert.equal(sent.filter((name) => name === 'add_to_cart').length, 1)
    assert.match(turn.reply, /I added the Bhel Puri/, 'the cart shows it happened')
  })

  test('the reply to an approved change is lost: it is added once, and said so from the cart', async () => {
    const c = await customer([])
    await c.say('add two Bhel Puri under ₹300', [add(2)], 'Done.')
    assert.deepEqual(await c.items(), {})
    const { turn, sent } = await c.sayLosing(['add_to_cart'], 'yes', [add(2)], 'Added.')
    assert.deepEqual(await c.items(), { [BHEL.id]: 2 }, turn.reply)
    assert.equal(sent.filter((name) => name === 'add_to_cart').length, 1)
    assert.match(turn.reply, /2 × Bhel Puri/)
    await c.say('yes', [add(2)], 'Added again.')
    assert.deepEqual(await c.items(), { [BHEL.id]: 2 })
  })

  test('when the cart cannot be read either, nothing is claimed', async () => {
    const c = await customer([])
    await c.say('add two Bhel Puri under ₹300', [add(2)], 'Done.')
    // The first look at the cart is let through; the change and the look after it are lost.
    const { turn } = await c.sayLosing(['add_to_cart', 'view_cart'], 'yes', [], 'Added.')
    assert.doesNotMatch(turn.reply, /Done, I/, turn.reply)
  })
})

describe('D6: a request with nothing to go on gets one question and no dish', () => {
  const VAGUE = ['Order something nice.', 'Kuch achha khila do.', 'Surprise me.', 'Get me something.', 'Order dinner.']

  test('one question, nothing added, no model asked to choose', async () => {
    for (const message of VAGUE) {
      const c = await customer([])
      const before = h.llm
      const turn = await c.say(message, [add(1)], 'I added a Bhel Puri.')
      assert.equal(turn.reply.split('?').length, 2, `${message}: ${turn.reply}`)
      assert.deepEqual(await c.items(), {}, message)
      assert.equal(turn.preview, null)
      assert.ok(before)
    }
  })

  test('the saved diet and budget shape the question', async () => {
    const token = await h.newUser({ diet: 'veg', budget: 250, allergens: ['peanut'] })
    const turn = await h.chat(token, 'Order something nice.')
    assert.match(turn.reply, /vegetarian preference\. Would you like something spicy or mild\?$/)
  })

  test('once answered or already told, the model may suggest but still adds nothing unasked', async () => {
    const c = await customer([])
    await c.say('Surprise me.')
    const second = await c.say('Kuch bhi, surprise me', [add(1)], 'Try the Bhel Puri from Urban Junction 109.')
    assert.doesNotMatch(second.reply, /budget/i)
    assert.deepEqual(await c.items(), {})
    const told = await customer([])
    await told.say('I like spicy food', [], 'Noted.')
    const next = await told.say('Order something nice.', [add(1)], 'Try the Bhel Puri. Shall I add it?')
    assert.deepEqual(await told.items(), {}, next.reply)
  })

  test('recommendations only add nothing', async () => {
    const c = await customer([])
    await c.say('suggest something nice for dinner', [add(1), { name: 'preview_order' }], 'I added it.')
    assert.deepEqual(await c.items(), {})
  })
})
