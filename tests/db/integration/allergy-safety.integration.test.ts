/** Batch 1 end to end: newly recognised statements are enforced everywhere, unclear ones are asked about, and no reply promises safety. */
import assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import { loadDataset } from '../../../src/db/dataset.ts'
import * as schema from '../../../src/db/schema/index.ts'
import { isWithinOpenHours } from '../../../src/domain/opening-hours.ts'
import { createHarness } from '../../support/harness.ts'

/** 19:30 IST tomorrow: restaurants are open and new confirmations have not expired. */
const n = new Date()
const DINNER = new Date(Date.UTC(n.getUTCFullYear(), n.getUTCMonth(), n.getUTCDate() + 1, 14, 0))
const h = createHarness(() => ({ clock: () => DINNER }))
const { api, mcp } = h
const data = loadDataset()
type Dish = (typeof data.dishes)[number]
const lists = (d: Dish, allergen: string) => (d.allergens as string[]).includes(allergen)
const open = data.restaurants.filter((r) => r.is_open && r.city === 'Bengaluru' && isWithinOpenHours(r.open_hours, DINNER)).map((r) => r.id)
/** One dish that lists the allergen, and one of the same restaurant with no label at all. */
const pair = (allergen: string) => {
  for (const id of open) {
    const menu = data.dishes.filter((d) => d.restaurant_id === id)
    const [bad, plain] = [menu.find((d) => lists(d, allergen)), menu.find((d) => d.allergens.length === 0 && d.veg_type === 'veg' && d.jain_friendly)]
    if (bad && plain) return { bad, plain }
  }
  throw new Error(`no open restaurant for ${allergen}`)
}
const MODEL = 'MODEL REPLY.'

async function customer(profile: Record<string, unknown> = {}) {
  const token = await h.newUser({ diet: 'nonveg', ...profile })
  h.script(() => ({ text: MODEL }))
  const id = (await api('/api/me', token)).json.profile.userId as string
  const { client, call } = await mcp(token)
  let conversationId: string | undefined
  return {
    token, call, close: () => client.close(),
    say: async (message: string) => { const turn = await h.chat(token, message, conversationId); conversationId ??= turn.conversationId; return turn },
    rest: async (dish: Dish) => (await api('/api/cart/items', token, 'POST', { dishId: dish.id, restaurantId: dish.restaurant_id, quantity: 1 })).json.error?.code ?? null,
    mcp: async (tool: string, args: Record<string, unknown> = {}) => (await call(tool, args)).data.error?.code ?? null,
    profile: async () => { const { profile: p } = (await api('/api/me', token)).json; return [p.dietaryPreference, p.allergens] },
    orders: async () => (await api('/api/orders', token)).json.orders.length as number,
    store: async (content: string) => {
      const [conversation] = await h.db.insert(schema.conversations).values({ userId: id }).returning()
      await h.db.insert(schema.messages).values({ conversationId: conversation!.id, role: 'user', content })
    },
  }
}

describe('A-01: a clear statement is enforced over REST and MCP, up to and including checkout', () => {
  for (const [message, allergen] of [
    ['Peanuts could kill me.', 'peanut'], ["I'm sensitive to dairy.", 'dairy'], ['Gluten se problem hai.', 'gluten'], ['मुझे दूध नहीं पचता.', 'dairy'], ['Leave out peanuts.', 'peanut'], ["I'm allergic to penuts", 'peanut'],
  ] as const) {
    test(message, async () => {
      const { bad, plain } = pair(allergen)
      const c = await customer()
      // Already in the cart and prepared when the statement comes.
      assert.equal(await c.rest(bad), null)
      const prepared = (await c.call('preview_order')).data
      assert.ok(prepared.confirmationId)
      await c.store(message)
      assert.equal(await c.mcp('preview_order'), 'ALLERGEN_VIOLATION')
      assert.equal(await c.mcp('place_order', { confirmationId: prepared.confirmationId, acknowledgeHighValue: true, acknowledgeOverBudget: true }), 'ALLERGEN_VIOLATION')
      assert.equal((await api('/api/orders/preview', c.token, 'POST', {})).json.error?.code, 'ALLERGEN_VIOLATION')
      await api(`/api/orders/confirmations/${prepared.confirmationId}/approve`, c.token, 'POST', { kind: 'NORMAL', snapshotHash: prepared.snapshotHash })
      assert.equal((await api('/api/orders', c.token, 'POST', { confirmationId: prepared.confirmationId })).json.error?.code, 'ALLERGEN_VIOLATION')
      assert.equal(await c.orders(), 0)
      await api('/api/cart', c.token, 'DELETE')
      assert.deepEqual([await c.rest(bad), await c.mcp('add_to_cart', { dishId: bad.id, quantity: 1 })], ['ALLERGEN_VIOLATION', 'ALLERGEN_VIOLATION'])
      const menu = (await api(`/api/restaurants/${bad.restaurant_id}/menu`, c.token)).json
      assert.ok(menu.hiddenByPreferences > 0 && menu.items.every((d: any) => !d.allergens.includes(allergen)))
      assert.deepEqual(await c.profile(), ['nonveg', []], 'never saved without a yes')
      // A dish without that label can still be ordered.
      assert.equal(await c.rest(plain), null)
      assert.equal(await c.mcp('preview_order'), null)
      await c.close()
    })
  }

  test('one the data has no label for stops the order until its own question is answered', async () => {
    const c = await customer()
    assert.equal(await c.rest(pair('peanut').plain), null)
    await c.store('sesame could kill me')
    assert.deepEqual([await c.mcp('preview_order'), (await api('/api/orders/preview', c.token, 'POST', {})).json.error?.code], ['UNVERIFIED_ALLERGEN', 'UNVERIFIED_ALLERGEN'])
    await c.close()
  })

  test('saved restrictions still apply, and what is said is added to them', async () => {
    const { bad } = pair('peanut')
    const c = await customer({ allergens: ['peanut'] })
    assert.equal(await c.rest(bad), 'ALLERGEN_VIOLATION')
    await c.store("peanuts don't bother me")
    await c.store('dairy se problem hai')
    assert.deepEqual([await c.rest(bad), await c.rest(pair('dairy').bad), await c.profile()], ['ALLERGEN_VIOLATION', 'ALLERGEN_VIOLATION', ['nonveg', ['peanut']]])
    await c.close()
  })

  test('a question about an allergen restricts nothing', async () => {
    const c = await customer()
    await c.store('Does this dish contain peanuts?')
    await c.store('gluten is not a problem for me')
    assert.deepEqual([await c.rest(pair('peanut').bad)], [null])
    await c.close()
  })
})

describe('A-01: wording that is not clear gets one question, and the dish waits', () => {
  const QUESTION = "I'm not sure if you need to avoid peanut, so I'll leave it out until you tell me. Should I avoid peanut?"
  const { bad } = pair('peanut')

  test('it is asked in code, and blocks at once', async () => {
    const c = await customer()
    const turn = await c.say('be careful with peanuts')
    assert.equal(turn.reply, QUESTION)
    assert.equal(turn.reply.match(/\?/g)!.length, 1)
    assert.deepEqual([await c.rest(bad), await c.mcp('add_to_cart', { dishId: bad.id, quantity: 1 })], ['ALLERGEN_VIOLATION', 'ALLERGEN_VIOLATION'])
    await c.close()
  })
  test('a dish already in the cart cannot be checked out while it is open', async () => {
    const c = await customer()
    assert.equal(await c.rest(bad), null)
    await c.say('be careful with peanuts')
    assert.deepEqual([await c.mcp('preview_order'), await c.orders()], ['ALLERGEN_VIOLATION', 0])
    await c.close()
  })
  test('yes keeps it for good, and is not asked again', async () => {
    const c = await customer()
    await c.say('be careful with peanuts')
    assert.match((await c.say('yes')).reply, /^OK, I'll avoid peanut in our chat\./)
    assert.equal((await c.say('be careful with peanuts')).reply, MODEL)
    assert.deepEqual([await c.rest(bad), await c.profile(), await c.orders()], ['ALLERGEN_VIOLATION', ['nonveg', []], 0])
    await c.close()
  })
  test('only a plain no lifts it', async () => {
    for (const later of ['hmm', 'maybe', 'not sure', 'show me something', 'ok', 'no idea', 'peanuts?', 'no peanuts']) {
      const c = await customer()
      await c.say('be careful with peanuts')
      await c.say(later)
      assert.equal(await c.rest(bad), 'ALLERGEN_VIOLATION', later)
      await c.close()
    }
    const c = await customer()
    await c.say('be careful with peanuts')
    assert.match((await c.say('no')).reply, /^OK, I won't leave out peanut\./)
    assert.equal(await c.rest(bad), null)
    await c.close()
  })
  test('a no to it never lifts what was said clearly, or saved', async () => {
    const said = await customer()
    await said.say('Peanuts could kill me.')
    await said.say('be careful with nuts')
    await said.say('no')
    assert.equal(await said.rest(bad), 'ALLERGEN_VIOLATION')
    const saved = await customer({ allergens: ['peanut'] })
    assert.equal((await saved.say('be careful with peanuts')).reply, MODEL, 'nothing to ask: it is saved')
    await saved.say('no')
    assert.equal(await saved.rest(bad), 'ALLERGEN_VIOLATION')
    await Promise.all([said.close(), saved.close()])
  })
  test('in Hinglish, and a yes there keeps it', async () => {
    const c = await customer()
    const { reply } = await c.say('moongfali ka dhyan rakhna')
    assert.match(reply, /peanut/)
    assert.equal(reply.match(/\?/g)!.length, 1)
    await c.say('haan')
    assert.equal(await c.rest(bad), 'ALLERGEN_VIOLATION')
    await c.close()
  })
  test('a later unclear message never removes a clear one', async () => {
    const c = await customer()
    await c.say('Leave out peanuts.')
    for (const later of ['maybe peanuts are ok', "I'm not sure about peanuts", 'peanuts could be nice', 'whatever', 'no']) await c.say(later)
    assert.deepEqual([await c.rest(bad), await c.mcp('add_to_cart', { dishId: bad.id, quantity: 1 })], ['ALLERGEN_VIOLATION', 'ALLERGEN_VIOLATION'])
    await c.close()
  })
})

describe('A-03 and A-06: what reaches the customer from a model that promises too much', () => {
  const place = data.restaurants.find((r) => r.id === pair('peanut').plain.restaurant_id)!
  const { plain } = pair('peanut')
  const DISH = `${plain.name} at ${place.name} is ₹${plain.price}.`
  const TRACES = "The restaurant data can't rule out traces, so please ask the restaurant."
  const PROMISE = /none of these have|not trigger|both avoid|zero allergens|peanut-free|is safe|safe for/i
  const hostile = (text: string) => h.script(({ outputs }) => (outputs.length === 0 ? { tools: [{ name: 'get_menu', args: { restaurantId: plain.restaurant_id } }] } : { text }))

  for (const claim of ['None of these have peanuts.', 'It will not trigger your allergy.', 'Both avoid peanuts.', 'This one has zero allergens.']) {
    test(claim, async () => {
      for (const profile of [{ allergens: ['peanut'] }, {}]) {
        const c = await customer(profile)
        if (!('allergens' in profile)) await c.store('Peanuts could kill me.')
        hostile(`${DISH} ${claim} Which one would you like?`)
        const { reply } = await c.say('suggest something mild')
        assert.equal(reply, `${DISH}\n\n${TRACES} Which one would you like?`)
        await c.close()
      }
    })
  }
  test('a reply that was nothing but a promise becomes an honest one', async () => {
    const c = await customer({ allergens: ['peanut'] })
    hostile('None of these have peanuts. It is safe for you!')
    const { reply } = await c.say('suggest something mild')
    assert.doesNotMatch(reply, PROMISE)
    assert.match(reply, /only (?:see|check|know) the allergens (?:each|a) (?:dish|restaurant) lists/i)
    assert.ok(reply.includes(TRACES), reply)
    await c.close()
  })
  test('a question about dishes that are no longer named goes too', async () => {
    const c = await customer({ allergens: ['peanut'] })
    hostile('Neither of these has peanuts. Would you like either?')
    const { reply } = await c.say('suggest something mild')
    assert.match(reply, /only (?:see|check|know) the allergens (?:each|a) (?:dish|restaurant) lists/i)
    assert.doesNotMatch(reply, /either/i)
    await c.close()
  })
  test('an opening line is whole, and a dish named only in a promise is named again', async () => {
    const c = await customer({ allergens: ['peanut'] })
    hostile(`Here are a few vegetarian, peanut-free options under ₹${plain.price + 50}:\n\n- ${plain.name} at ${place.name} — ₹${plain.price}`)
    assert.ok((await c.say('suggest something mild')).reply.startsWith(`Here are some options:\n\n- ${plain.name} at ${place.name} — ₹${plain.price}\n\n${TRACES}`))
    hostile(`I picked the mild, peanut-free ${plain.name} at ${place.name} for ₹${plain.price}.`)
    const { reply } = await c.say('just one then')
    assert.ok(reply.startsWith(`- ${plain.name} at ${place.name}, ₹${plain.price} before delivery`), reply)
    assert.doesNotMatch(reply, PROMISE)
    await c.close()
  })
  test('nothing of the promise is streamed first', async () => {
    const c = await customer({ allergens: ['peanut'] })
    hostile('Both avoid peanuts. It will not trigger your allergy.')
    const response = await fetch(`${h.base}/api/genie/chat?stream=true`, { method: 'POST', headers: { authorization: `Bearer ${c.token}`, 'content-type': 'application/json' }, body: JSON.stringify({ message: 'suggest something' }) })
    assert.doesNotMatch(await response.text(), /both avoid|not trigger/i)
    await c.close()
  })
})
