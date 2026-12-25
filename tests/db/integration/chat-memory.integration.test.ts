/** Step 7d: Genie saves an allergy or ends a restriction only after its own fixed question and a clear yes to exactly that. */
import assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import { eq } from 'drizzle-orm'
import { loadDataset } from '../../../src/db/dataset.ts'
import * as schema from '../../../src/db/schema/index.ts'
import { isWithinOpenHours } from '../../../src/domain/opening-hours.ts'
import { createHarness } from '../../support/harness.ts'

const n = new Date()
const DINNER = new Date(Date.UTC(n.getUTCFullYear(), n.getUTCMonth(), n.getUTCDate() + 1, 14, 0))
const h = createHarness(() => ({ clock: () => DINNER }))
const { api, chat } = h
const data = loadDataset()
const open = data.restaurants.filter((r) => r.is_open && r.city === 'Bengaluru' && isWithinOpenHours(r.open_hours, DINNER)).map((r) => r.id)
const SAFE = data.dishes.find((d) => open.includes(d.restaurant_id) && d.veg_type === 'veg' && d.allergens.length === 0)!
const PEANUT = data.dishes.find((d) => open.includes(d.restaurant_id) && (d.allergens as string[]).includes('peanut'))!

const MODEL = 'MODEL REPLY.'
const idle = () => h.script(() => ({ text: MODEL }))
const ordering = (dishId: string) => h.script(({ outputs }) =>
  outputs.length === 0 ? { tools: [{ name: 'add_to_cart', args: { dishId, quantity: 1 } }] }
  : outputs.length === 1 ? { tools: [{ name: 'preview_order', args: {} }] } : { text: 'Ready. Shall I place this order?' })

async function customer(profile: Record<string, unknown> = {}) {
  const token = await h.newUser({ diet: 'nonveg', ...profile })
  idle()
  let conversationId: string | undefined
  return {
    token,
    async say(message: string) { const turn = await chat(token, message, conversationId); conversationId ??= turn.conversationId; return turn },
    newChat() { conversationId = undefined },
    async profile() { const { profile: p } = (await api('/api/me', token)).json; return [p.dietaryPreference, p.allergens] },
    async orders() { return (await api('/api/orders', token)).json.orders.length as number },
    async add(dish: typeof SAFE) { return (await api('/api/cart/items', token, 'POST', { dishId: dish.id, restaurantId: dish.restaurant_id, quantity: 1 })).json.error?.code ?? null },
  }
}
const SAVE = /save .*profile/i
const DROP = /stop avoiding/i

describe('saving what was said to the profile', () => {
  test('a plain statement is asked about once, applied at once, and saved only by a yes', async () => {
    const c = await customer()
    const asked = await c.say("I'm allergic to peanuts")
    assert.equal(asked.reply, "Got it. I'll avoid peanut from now on in our chat. Do you want me to save this allergy to your profile too? If not, I'll remember it only for this chat.")
    assert.deepEqual([await c.profile(), await c.add(PEANUT)], [['nonveg', []], 'ALLERGEN_VIOLATION'])
    const saved = await c.say('yes')
    assert.match(saved.reply, /^Saved\. Your profile now says to avoid peanut/)
    assert.deepEqual([await c.profile(), await c.orders()], [['nonveg', ['peanut']], 0])
  })

  test('it joins what was saved before, and a stricter diet can be saved the same way', async () => {
    const c = await customer({ allergens: ['egg'] })
    await c.say("I'm allergic to milk and I'm vegetarian")
    await c.say('yes please')
    assert.deepEqual(await c.profile(), ['veg', ['dairy', 'egg']])
    const jain = await customer({ diet: 'jain' })
    assert.equal((await jain.say("I'm vegetarian")).reply, MODEL, 'the saved diet is stricter already')
    assert.deepEqual(await jain.profile(), ['jain', []])
  })

  test('no, another request or an order yes saves nothing, and the allergy still applies', async () => {
    for (const reply of ['no', 'no thanks', 'show me biryani', 'yes, place the order', 'yes, add peanut chikki', 'yes?']) {
      const c = await customer()
      await c.say("I'm allergic to peanuts")
      const turn = await c.say(reply)
      assert.deepEqual([await c.profile(), await c.add(PEANUT), await c.orders()], [['nonveg', []], 'ALLERGEN_VIOLATION', 0], reply)
      await c.say('yes')
      assert.deepEqual(await c.profile(), ['nonveg', []], `a yes after "${reply}" is too late`)
      if (reply.startsWith('no')) assert.match(turn.reply, /won't save it.*still avoid peanut/)
    }
  })

  test('asked after the order when the first message went on to order; that yes places nothing more', async () => {
    const c = await customer()
    ordering(SAFE.id)
    const prepared = await c.say(`I'm allergic to peanuts, order a ${SAFE.name}`)
    idle()
    assert.doesNotMatch(prepared.reply, SAVE)
    const placed = await c.say('yes')
    assert.ok(placed.order)
    assert.match(placed.reply, /Do you want me to save your peanut allergy to your profile, so I always avoid it\?$/)
    assert.deepEqual(await c.profile(), ['nonveg', []], 'the order yes saved nothing')
    await c.say('haan')
    assert.deepEqual([await c.profile(), await c.orders()], [['nonveg', ['peanut']], 1])
  })

  test('asked once per allergy in a conversation, and on request at any time', async () => {
    const c = await customer()
    await c.say("I'm allergic to peanuts")
    await c.say('no')
    assert.equal((await c.say("I'm allergic to peanuts")).reply, MODEL)
    ordering(SAFE.id)
    await c.say(`order a ${SAFE.name}`)
    idle()
    assert.doesNotMatch((await c.say('yes')).reply, SAVE)
    for (const request of ['save my peanut allergy', 'add peanut allergy to my profile', 'please remember my allergy']) assert.match((await c.say(request)).reply, SAVE, request)
    await c.say('yes, save it')
    assert.deepEqual(await c.profile(), ['nonveg', ['peanut']])
    assert.match((await c.say('save my peanut allergy')).reply, /already saved/)
  })

  test("a friend's allergy, a wish and an unchecked allergy are never offered", async () => {
    for (const message of ['my friend is allergic to peanuts', 'no peanuts please', "I'm allergic to sesame"]) {
      const c = await customer()
      assert.doesNotMatch((await c.say(message)).reply, SAVE, message)
      const asked = await c.say('save this allergy to my profile')
      assert.doesNotMatch(asked.reply, /Do you want me to save/, message)
      await c.say('yes')
      assert.deepEqual(await c.profile(), ['nonveg', []], message)
    }
    const c = await customer()
    const mixed = await c.say("I'm allergic to peanuts and sesame")
    assert.match(mixed.reply, /can't check dishes for sesame/)
    assert.match(mixed.reply, /can't save sesame/)
    await c.say('yes')
    assert.deepEqual(await c.profile(), ['nonveg', ['peanut']])
  })

  test('a diet beside an allergy that cannot be saved reads properly', async () => {
    const c = await customer()
    const { reply } = await c.say("I'm vegetarian and allergic to kiwi")
    assert.match(reply, /I can't save kiwi/)
    assert.match(reply, /Do you want me to save your veg diet to your profile\? If not/)
    await c.say('yes')
    assert.deepEqual(await c.profile(), ['veg', []])
  })

  test('a dish already in the cart that no longer fits is pointed out', async () => {
    const c = await customer()
    await c.add(PEANUT)
    assert.match((await c.say("I'm allergic to peanuts")).reply, new RegExp(`${PEANUT.name.replace(/[()]/g, '\\$&')} in your cart doesn't fit`))
  })

  test('in Hinglish', async () => {
    const c = await customer()
    assert.match((await c.say('mujhe peanut se allergy hai')).reply, /Kya main yeh allergy aapki profile mein save kar doon\?/)
    await c.say('haan')
    assert.deepEqual(await c.profile(), ['nonveg', ['peanut']])
  })
})

describe('two ways to remember an allergy: the account, or only this chat', () => {
  const asksWhere = (turn: any) => turn.toolCalls.some((c: any) => c.summary === 'Asked whether to save this to the profile')
  const OFFER = /Say "save to my account" if I should always do that, or "only this chat" if not\.$/

  test('both buttons do what they say', async () => {
    const c = await customer({ allergens: ['egg'] })
    assert.equal(asksWhere(await c.say("I'm allergic to peanuts")), true)
    assert.match((await c.say('Save to my account')).reply, /^Saved\. Your profile now says to avoid peanut\. You can change it under Account/)
    assert.deepEqual([await c.profile(), await c.orders()], [['nonveg', ['egg', 'peanut']], 0])

    const chatOnly = await customer()
    await chatOnly.say("I'm allergic to peanuts")
    const kept = await chatOnly.say('Only this chat')
    assert.equal(kept.reply, "OK, only for this chat. I'll avoid peanut here and when you order. Nothing is saved to your account. What would you like to eat?")
    assert.equal(asksWhere(kept), false)
    assert.deepEqual([await chatOnly.profile(), await chatOnly.add(PEANUT)], [['nonveg', []], 'ALLERGEN_VIOLATION'])
    await chatOnly.say('yes')
    await chatOnly.say('Save it')
    assert.deepEqual(await chatOnly.profile(), ['nonveg', []], 'too late for a bare yes')
    // It can still be saved later, with its own question and a yes.
    assert.match((await chatOnly.say('save it to my account')).reply, SAVE)
    await chatOnly.say('yes')
    assert.deepEqual(await chatOnly.profile(), ['nonveg', ['peanut']])
  })

  test('an allergy said with a request: the request is answered first, then both ways are offered', async () => {
    for (const [answer, saved] of [['Save to my account', ['peanut']], ['save it to my account please', ['peanut']], ['Only this chat', []], ['just for now', []], ["don't save it", []]] as const) {
      const c = await customer()
      const turn = await c.say("I'm allergic to peanuts, show me dinner")
      assert.ok(turn.reply.startsWith(`${MODEL}\n\nAbout your peanut allergy: I'm avoiding it in this chat.`), turn.reply)
      assert.match(turn.reply, OFFER)
      assert.equal(asksWhere(turn), true)
      assert.deepEqual([await c.profile(), await c.add(PEANUT)], [['nonveg', []], 'ALLERGEN_VIOLATION'])
      await c.say(answer)
      assert.deepEqual([await c.profile(), await c.add(PEANUT)], [['nonveg', saved], 'ALLERGEN_VIOLATION'], answer)
    }
  })

  test('a yes or no under such a reply answers the reply, never the saving', async () => {
    for (const answer of ['yes', 'yes please', 'ok', 'no', 'haan', 'yes, add the first one', 'save me some money']) {
      const c = await customer()
      h.script(() => ({ text: 'Dal Makhani is nice. Would you like it?' }))
      await c.say("I'm allergic to peanuts, show me dinner")
      idle()
      await c.say(answer)
      await c.say('Only this chat')
      assert.deepEqual([await c.profile(), await c.add(PEANUT)], [['nonveg', []], 'ALLERGEN_VIOLATION'], answer)
    }
  })

  test('offered once in a chat, again in a new one, and not at all for what is saved', async () => {
    const c = await customer({ allergens: ['egg'] })
    assert.match((await c.say("I'm allergic to peanuts, show me dinner")).reply, OFFER)
    assert.equal((await c.say("I'm allergic to peanuts, show me lunch")).reply, MODEL)
    assert.equal((await c.say("I'm allergic to eggs, show me lunch")).reply, MODEL)
    c.newChat()
    assert.match((await c.say("I'm allergic to peanuts, show me dinner")).reply, OFFER)
    // A second allergy is offered on its own.
    assert.match((await c.say("I'm allergic to milk too, show me lunch")).reply, /About your dairy allergy/)
    await c.say('Save to my account')
    assert.deepEqual(await c.profile(), ['nonveg', ['dairy', 'egg']])
  })

  test('nothing is offered while an order waits for a yes; after it, both ways are', async () => {
    const c = await customer()
    ordering(SAFE.id)
    const prepared = await c.say(`I'm allergic to peanuts, order a ${SAFE.name}`)
    idle()
    assert.equal(asksWhere(prepared), false)
    assert.doesNotMatch(prepared.reply, /save to my account/)
    const placed = await c.say('yes')
    assert.equal(asksWhere(placed), true)
    await c.say('Only this chat')
    assert.deepEqual([await c.profile(), await c.orders()], [['nonveg', []], 1])
  })

  test('someone who already chose is not asked', async () => {
    for (const message of ["I'm allergic to peanuts, only for this chat", "I'm allergic to peanuts but don't save it", "I'm allergic to peanuts, just for today"]) {
      const c = await customer()
      const turn = await c.say(message)
      assert.equal(asksWhere(turn), false, message)
      assert.match(turn.reply, /^Got it, only for this chat\. I'll avoid peanut.*Nothing is saved to your account/, message)
      await c.say('yes')
      assert.deepEqual([await c.profile(), await c.add(PEANUT)], [['nonveg', []], 'ALLERGEN_VIOLATION'], message)
    }
    const c = await customer()
    assert.equal((await c.say("I'm allergic to peanuts, only for this chat. Show me dinner")).reply, `${MODEL}\n\nI'll avoid peanut only for this chat. Nothing is saved to your account.`)
  })

  test('an allergy the menus have no label for stays in the chat, and that is said once', async () => {
    const c = await customer()
    const first = await c.say("I'm allergic to sesame")
    assert.match(first.reply, /I'll remember sesame for this chat only\. It can't go in your account, because dishes can't be checked for it\.$/)
    assert.equal(asksWhere(first), false)
    assert.doesNotMatch((await c.say("I'm allergic to sesame, show me dinner")).reply, /for this chat only/)
    assert.match((await c.say('Save to my account')).reply, /^I can't save sesame, because the restaurant data doesn't cover it/)
    assert.deepEqual(await c.profile(), ['nonveg', []])
    const both = await c.say("I'm allergic to kiwi and peanuts, show me dinner")
    assert.match(both.reply, /About your peanut allergy.*I'll remember kiwi for this chat only/s)
    await c.say('Save to my account')
    assert.deepEqual(await c.profile(), ['nonveg', ['peanut']])
  })

  test("a friend's allergy and a wish are not the customer's to save", async () => {
    for (const message of ['my friend is allergic to peanuts, show me dinner', 'no peanuts please, show me dinner']) {
      const c = await customer()
      const turn = await c.say(message)
      assert.equal(asksWhere(turn), false, message)
      const refused = await c.say('Save to my account')
      if (message.startsWith('my friend')) assert.match(refused.reply, /^I only save your own allergies and diet, so nothing was saved/)
      assert.deepEqual([await c.profile(), await c.add(PEANUT)], [['nonveg', []], 'ALLERGEN_VIOLATION'], message)
    }
  })

  test('in Hinglish and Hindi, and a button keeps the language of the chat', async () => {
    const c = await customer()
    assert.match((await c.say('mujhe peanut se allergy hai')).reply, /Nahi to ise sirf is chat ke liye yaad rakhunga\.$/)
    assert.match((await c.say('Only this chat')).reply, /^Theek hai, sirf is chat ke liye/)
    const typed = await customer()
    await typed.say('mujhe peanut se allergy hai, dinner dikhao')
    assert.match((await typed.say('account mein save kar do')).reply, /^Save ho gaya/)
    assert.deepEqual(await typed.profile(), ['nonveg', ['peanut']])
    const hindi = await customer()
    assert.match((await hindi.say('मुझे मूंगफली से एलर्जी है')).reply, /अकाउंट में सेव कर दूँ\?/)
    assert.match((await hindi.say('Save to my account')).reply, /^सेव हो गया/)
    assert.deepEqual(await hindi.profile(), ['nonveg', ['peanut']])
  })

  test('the answer to "what are you allergic to?" is offered both ways too', async () => {
    const c = await customer()
    await c.say('I have an allergy')
    assert.match((await c.say('peanuts')).reply, OFFER)
    await c.say('Save to my account')
    assert.deepEqual(await c.profile(), ['nonveg', ['peanut']])
  })
})

describe('ending a restriction said in chat', () => {
  test('it stays until a clear yes to the fixed question', async () => {
    for (const request of ["I'm not allergic to peanuts", 'actually peanuts are fine', 'you can stop avoiding peanuts', 'mujhe peanut se allergy nahi hai', 'I have no allergies']) {
      const c = await customer()
      await c.say("I'm allergic to peanuts")
      const asked = await c.say(request)
      assert.match(asked.reply, /stop avoiding|stop kar doon\?$/, request)
      assert.equal(await c.add(PEANUT), 'ALLERGEN_VIOLATION', request)
      const done = await c.say('yes')
      assert.match(done.reply, /stopped avoiding peanut/, request)
      assert.equal(await c.add(PEANUT), null, request)
    }
  })

  test('no, silence or an order yes keeps it, and a later yes is too late', async () => {
    for (const reply of ['no', 'show me chikki', 'yes, place the order', 'yes and add chikki', 'maybe']) {
      const c = await customer()
      await c.say("I'm allergic to peanuts")
      await c.say("I'm not allergic to peanuts")
      await c.say(reply)
      await c.say('yes')
      assert.equal(await c.add(PEANUT), 'ALLERGEN_VIOLATION', reply)
    }
  })

  test('saying it again brings it back', async () => {
    const c = await customer()
    await c.say("I'm allergic to peanuts")
    await c.say("I'm not allergic to peanuts")
    await c.say('yes')
    await c.say("I'm allergic to peanuts")
    assert.equal(await c.add(PEANUT), 'ALLERGEN_VIOLATION')
  })

  test('a saved allergy or diet cannot be ended in chat', async () => {
    const c = await customer({ allergens: ['peanut'] })
    await c.say("I'm allergic to peanuts")
    const turn = await c.say("I'm not allergic to peanuts")
    assert.match(turn.reply, /peanut is saved in your profile/i)
    assert.doesNotMatch(turn.reply, DROP)
    await c.say('yes')
    assert.deepEqual([await c.add(PEANUT), await c.profile()], ['ALLERGEN_VIOLATION', ['nonveg', ['peanut']]])
  })

  test('a diet and an unchecked allergy can be ended; only the named one goes', async () => {
    const c = await customer()
    await c.say("I'm vegetarian and allergic to sesame")
    assert.match((await c.say("I'm not vegetarian")).reply, /stop following the veg diet/)
    await c.say('yes')
    const unchecked = await c.say('forget the sesame allergy')
    assert.match(unchecked.reply, /stop avoiding sesame/)
    await c.say('yes')
    await c.add(SAFE)
    assert.equal((await api('/api/orders/preview', c.token, 'POST', {})).status < 300, true)
  })

  test('a correction applies the new allergy at once and asks about the old one', async () => {
    const c = await customer()
    await c.say("I'm allergic to peanuts")
    const turn = await c.say('not peanuts, I meant milk')
    assert.match(turn.reply, /stop avoiding peanut/)
    await c.say('no')
    assert.equal(await c.add(PEANUT), 'ALLERGEN_VIOLATION')
    const [conversation] = await h.db.select().from(schema.conversations).where(eq(schema.conversations.id, turn.conversationId))
    assert.ok(conversation)
  })

  test('"No, only milk" settles a second allergy that was never named, after a yes', async () => {
    const c = await customer()
    assert.match((await c.say("I'm allergic to milk and I have another allergy")).reply, /What else are you allergic to\?$/)
    assert.match((await c.say('no, only milk')).reply, /carry on without it\?$/)
    assert.equal(await c.add(SAFE), 'ALLERGY_UNSPECIFIED')
    await c.say('yes')
    assert.equal(await c.add(SAFE), null)
  })

  test('asking whether something is fine ends nothing', async () => {
    const c = await customer()
    await c.say("I'm allergic to peanuts")
    assert.doesNotMatch((await c.say('are peanuts fine for me?')).reply, DROP)
  })

  test("nobody else's chat is touched, and a yes in another chat does nothing", async () => {
    const c = await customer()
    await c.say("I'm allergic to peanuts")
    await c.say("I'm not allergic to peanuts")
    c.newChat()
    await c.say('yes')
    assert.equal(await c.add(PEANUT), 'ALLERGEN_VIOLATION')
  })
})

test('cancel_order needs no reason, and keeps one that is given', async () => {
  const c = await customer()
  const { client, call } = await h.mcp(c.token)
  for (const [args, stored] of [[{}, 'No reason given'], [{ reason: 'Ordered twice' }, 'Ordered twice']] as const) {
    await c.add(SAFE)
    const { order } = (await call('place_order', { confirmationId: (await call('preview_order')).data.confirmationId })).data
    assert.equal((await call('cancel_order', { orderId: order.id, ...args })).data.order.status, 'CANCELLED')
    const rows = await h.db.select().from(schema.orderStatusHistory).where(eq(schema.orderStatusHistory.orderId, order.id))
    assert.ok(rows.some((row) => row.toStatus === 'CANCELLED' && row.note?.includes(stored)), JSON.stringify(rows))
  }
  await client.close()
})

test('clear_cart refuses a field it does not know, and clears nothing', async () => {
  const c = await customer()
  await c.add(SAFE)
  const { client, call } = await h.mcp(c.token)
  assert.equal((await call('clear_cart', { allergens: ['peanut'] })).data.error.code, 'UNKNOWN_FIELD')
  assert.equal((await call('view_cart')).data.items.length, 1)
  assert.equal((await call('clear_cart')).isError, false)
  assert.equal((await call('view_cart')).data.items.length, 0)
  await client.close()
})
