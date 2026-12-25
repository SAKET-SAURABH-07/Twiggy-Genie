/**
 * The real interface in a real browser, against the real server and PostgreSQL. Genie's language model
 * and the voice service are scripted so the run is free and repeatable; live answers are covered by `npm run eval`.
 * Uses the Chrome or Chromium already installed (CHROME_PATH overrides the location).
 */
import assert from 'node:assert/strict'
import { after, before, test } from 'node:test'
import type { AddressInfo } from 'node:net'
import { serve, type ServerType } from '@hono/node-server'
import { sql } from 'drizzle-orm'
import { migrate } from 'drizzle-orm/node-postgres/migrator'
import { chromium, type Browser, type Page } from 'playwright-core'
import { createDatabase } from '../../src/db/client.ts'
import { loadDataset } from '../../src/db/dataset.ts'
import { requireDatabaseUrl } from '../../src/db/env.ts'
import { MIGRATIONS_DIR } from '../../src/db/paths.ts'
import { seedCatalogue } from '../../src/db/seed.ts'
import { simulateAdvanceOrder } from '../../src/domain/simulator-service.ts'
import { createApp } from '../../src/server/app.ts'
import { createScriptedLlm, type ScriptContext } from '../support/scripted-llm.ts'

const url = requireDatabaseUrl(process.env['TEST_DATABASE_URL'], 'TEST_DATABASE_URL')
if (!/(?:^|[_-])test(?:$|[_-])/i.test(new URL(url).pathname.slice(1))) throw new Error('Refusing to reset a non-test database')

const OPEN_ALL_DAY = sql`UPDATE restaurants SET open_hours = '00:00-23:59'`

let connection: ReturnType<typeof createDatabase>
let server: ServerType
let browser: Browser
let base = ''
let script: (context: ScriptContext) => ReturnType<Parameters<typeof createScriptedLlm>[0]> = () => ({ text: 'Hello!' })
const problems: string[] = []
const heard: number[] = []
const spoken: string[] = []

before(async () => {
  connection = createDatabase(url)
  const { db } = connection
  await db.execute(sql`DROP SCHEMA IF EXISTS public CASCADE`)
  await db.execute(sql`DROP SCHEMA IF EXISTS drizzle CASCADE`)
  await db.execute(sql`CREATE SCHEMA public`)
  await migrate(db, { migrationsFolder: MIGRATIONS_DIR })
  await seedCatalogue(db, loadDataset())
  // The browser uses the real clock, so opening hours are widened to make the run independent of the time of day.
  await db.execute(OPEN_ALL_DAY)
  const app = createApp({
    db, allowedOriginHostnames: [], llmClient: createScriptedLlm((context) => script(context)).client,
    voice: {
      isConfigured: () => true,
      transcribe: async (audio) => { heard.push(audio.size); return 'Order one biryani' },
      speak: async (text) => { spoken.push(text); return new Uint8Array(200) },
    },
  })
  base = await new Promise((resolve) => {
    server = serve({ fetch: app.fetch, port: 0, hostname: '127.0.0.1' }, () => resolve(`http://127.0.0.1:${(server.address() as AddressInfo).port}/`))
  })
  const executablePath = process.env['CHROME_PATH']
  // A fake microphone that needs no permission prompt.
  const args = ['--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream']
  browser = await chromium.launch(executablePath ? { executablePath, args } : { channel: 'chrome', args })
})
after(async () => {
  await browser?.close()
  server?.close()
  await connection?.close()
})

async function api(path: string, token?: string, method = 'GET', body?: unknown) {
  const response = await fetch(base + path.slice(1), {
    method,
    headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), ...(body ? { 'content-type': 'application/json' } : {}) },
    ...(body ? { body: JSON.stringify(body) } : {}),
  })
  return (await response.json()) as any
}
const newUser = async (profile = {}) =>
  (await api('/api/eval/token', undefined, 'POST', { diet: 'nonveg', allergens: [], city: 'Hyderabad', ...profile })).token as string

async function openPage(token?: string, width = 1360, height = 860): Promise<Page> {
  const context = await browser.newContext({ viewport: { width, height } })
  // The TypeScript loader wraps named functions in a helper that a page does not have.
  await context.addInitScript('globalThis.__name = (value) => value')
  const page = await context.newPage()
  page.setDefaultTimeout(10_000)
  page.on('pageerror', (error) => problems.push(`page error: ${error.message}`))
  page.on('console', (message) => {
    if (message.type() === 'error' && !message.text().includes('Failed to load resource')) problems.push(message.text())
  })
  await page.goto(base)
  if (token) {
    await page.evaluate((value) => localStorage.setItem('twiggy.session', value), token)
    await page.reload()
    await page.locator('.cards .card, .empty').first().waitFor()
  }
  return page
}
async function fillCart(token: string, quantity: number) {
  const { restaurants } = await api('/api/restaurants?city=Hyderabad&openNow=true&limit=2', token)
  await api('/api/cart/items', token, 'POST', { restaurantId: restaurants[0].id, dishId: restaurants[0].matchingDishes[0].id, quantity })
  return restaurants
}

for (const [device, width, height] of [['desktop', 1360, 860], ['phone', 390, 844]] as const) {
  test(`${device}: create an account, find a dish, order it and see it in My Orders`, async () => {
    const page = await openPage(undefined, width, height)
    await page.getByRole('button', { name: 'Create an account' }).click()
    await page.getByLabel('Your name').fill('Meera Nair')
    await page.getByLabel('Email').fill(`${device}@example.com`)
    await page.getByLabel('Password').fill('correct-horse-9')
    await page.getByRole('button', { name: 'Continue' }).click()
    await page.getByLabel('Non-vegetarian').check()
    await page.getByLabel('Peanut').check()
    await page.getByRole('button', { name: 'Continue' }).click()
    await page.getByLabel('City').selectOption('Hyderabad')
    await page.getByLabel('Address').fill('Road No. 12, Banjara Hills')
    await page.getByRole('button', { name: 'Create account' }).click()
    await page.locator('.craving').first().click()
    await page.getByRole('heading', { name: /Results for/ }).waitFor()
    await page.locator('a.card').first().click()
    await page.getByRole('button', { name: /^Choose / }).first().click()
    await page.getByRole('button', { name: /^One more/ }).click()
    await page.getByRole('button', { name: /^Add ·/ }).click()
    await page.locator('dialog').waitFor({ state: 'detached' })
    await page.goto(`${base}#/cart`)
    await page.getByLabel('Note for delivery (optional)').fill('Leave with the guard')
    await page.getByRole('button', { name: 'Review order' }).click()
    await page.getByRole('button', { name: /^Confirm order/ }).click()
    await page.getByRole('heading', { name: 'Waiting for the restaurant' }).waitFor()
    assert.match(await page.locator('.bill').innerText(), /Leave with the guard/)
    // The session and the order survive a reload.
    await page.reload()
    await page.getByRole('heading', { name: 'Waiting for the restaurant' }).waitFor()
    await page.goto(`${base}#/orders`)
    // count() does not wait, so wait for the list itself first.
    await page.locator('.order-row').first().waitFor()
    assert.equal(await page.locator('.order-row').count(), 1)
    await page.context().close()
  })
}

for (const leaves of [false, true]) {
  test(`a delivery note survives a slow cart reply ${leaves ? 'that arrives after the customer left the box' : 'that arrives while it is being typed'}`, async () => {
    const token = await newUser()
    await fillCart(token, 1)
    const page = await openPage(token)
    let answer = () => {}
    const held = new Promise<void>((resolve) => { answer = resolve })
    await page.route('**/api/cart', async (route) => {
      if (route.request().method() === 'GET') await held
      await route.continue()
    })
    await page.evaluate(() => { location.hash = '#/cart' })
    const note = page.getByLabel('Note for delivery (optional)')
    await note.click()
    await page.keyboard.type(leaves ? 'Leave with the guard' : 'Leave with ')
    if (leaves) await page.getByRole('heading', { name: 'Your cart' }).click()
    assert.equal(await note.evaluate((box) => box === document.activeElement), !leaves)
    // Changed elsewhere, so the late reply must still reach the page.
    const [item] = (await api('/api/cart', token)).items
    await api(`/api/cart/items/${item.dishId}`, token, 'PATCH', { quantity: 2 })
    answer()
    await page.locator('.stepper', { hasText: '2' }).first().waitFor()
    if (!leaves) await page.keyboard.type('the guard')
    assert.equal(await note.inputValue(), 'Leave with the guard')
    await page.getByRole('button', { name: 'Review order' }).click()
    await page.getByText('Leave with the guard').waitFor()
    await page.getByRole('button', { name: /^Confirm order/ }).click()
    await page.locator('.timeline').waitFor()
    assert.equal((await api('/api/orders', token)).orders[0].deliveryInstructions, 'Leave with the guard')
    await page.context().close()
  })
}

test('large order: the extra acknowledgement is required, and a double click orders once', async () => {
  const token = await newUser()
  await fillCart(token, 12)
  const page = await openPage(token)
  await page.goto(`${base}#/review`)
  const confirm = page.getByRole('button', { name: /^Confirm order/ })
  await confirm.waitFor()
  assert.equal(await confirm.isDisabled(), true)
  await page.getByLabel(/above ₹2,000/).check()
  await confirm.dblclick()
  await page.locator('.timeline').waitFor()
  assert.equal((await api('/api/orders', token)).orders.length, 1)
  await page.context().close()
})

test('if the reply to "confirm" is lost, the page finds the real order and never makes a second', async () => {
  const token = await newUser()
  await fillCart(token, 1)
  const page = await openPage(token)
  await page.goto(`${base}#/review`)
  await page.route('**/api/orders', async (route) => {
    if (route.request().method() !== 'POST') return route.continue()
    await route.fetch()
    await route.abort()
  })
  await page.getByRole('button', { name: /^Confirm order/ }).click()
  await page.locator('.timeline').waitFor()
  assert.equal((await api('/api/orders', token)).orders.length, 1)
  await page.context().close()
})

test('a cart changed elsewhere is caught before ordering', async () => {
  const token = await newUser()
  await fillCart(token, 1)
  const page = await openPage(token)
  await page.goto(`${base}#/review`)
  await page.getByRole('button', { name: /^Confirm order/ }).waitFor()
  const [item] = (await api('/api/cart', token)).items
  await api(`/api/cart/items/${item.dishId}`, token, 'PATCH', { quantity: 3 })
  await page.getByRole('button', { name: /^Confirm order/ }).click()
  await page.getByText('This needs a fresh look').waitFor()
  assert.equal((await api('/api/orders', token)).orders.length, 0)
  await page.getByRole('button', { name: /^Check again/ }).click()
  await page.getByText('× 3').waitFor()
  await page.context().close()
})

test('tracking updates by itself, says it is simulated, and the order can be cancelled', async () => {
  const token = await newUser()
  await fillCart(token, 1)
  const preview = await api('/api/orders/preview', token, 'POST')
  await api(`/api/orders/confirmations/${preview.confirmationId}/approve`, token, 'POST', { kind: 'NORMAL', snapshotHash: preview.snapshotHash })
  const { order } = await api('/api/orders', token, 'POST', { confirmationId: preview.confirmationId })
  const page = await openPage(token)
  await page.goto(`${base}#/orders/${order.id}`)
  await page.getByRole('heading', { name: 'Waiting for the restaurant' }).waitFor()
  await simulateAdvanceOrder(connection.db, order.id, {})
  await page.getByRole('heading', { name: /^Accepted/ }).waitFor({ timeout: 15_000 })
  await page.getByText('progress is simulated').waitFor()
  await page.getByRole('button', { name: 'Cancel order' }).click()
  await page.getByRole('button', { name: 'I ordered by mistake' }).click()
  await page.getByRole('heading', { name: 'Cancelled' }).waitFor()
  await page.context().close()
})

test('a dish from another restaurant asks before replacing the cart', async () => {
  const token = await newUser()
  const [first, second] = await fillCart(token, 1)
  const page = await openPage(token)
  await page.goto(`${base}#/restaurant/${second.id}`)
  await page.getByRole('button', { name: /^Choose / }).first().click()
  await page.getByRole('button', { name: /^Add ·/ }).click()
  await page.getByRole('button', { name: 'Keep this cart' }).click()
  assert.equal((await api('/api/cart', token)).restaurant.id, first.id)
  await page.getByRole('button', { name: /^Add ·/ }).click()
  await page.getByRole('button', { name: /^Clear cart and add/ }).click()
  await page.locator('dialog').first().waitFor({ state: 'detached' })
  assert.equal((await api('/api/cart', token)).restaurant.id, second.id)
  await page.context().close()
})

test('Genie: chat prepares an order, the customer confirms it, and the chat knows it was placed', async () => {
  const token = await newUser()
  script = ({ outputs }) =>
    outputs.length === 0 ? { tools: [{ name: 'search_restaurants', args: { city: 'Hyderabad', dishQuery: 'biryani', openNow: true } }] }
    : outputs.length === 1 ? { tools: [{ name: 'add_to_cart', args: { dishId: outputs[0].restaurants[0].matchingDishes[0].id } }] }
    : outputs.length === 2 ? { tools: [{ name: 'preview_order' }] }
    : { text: 'Your biryani is ready to review.' }
  const page = await openPage(token)
  await page.goto(`${base}#/genie`)
  await page.getByLabel('Message Genie').fill('order one biryani')
  await page.keyboard.press('Enter')
  await page.getByText('Prepared your order for review').first().waitFor()
  await page.getByText('Your biryani is ready to review.').first().waitFor()
  // The cart panel beside the chat and the steps behind the reply show the same facts, in the customer's words.
  assert.match(await page.getByLabel('Your cart').innerText(), /Biryani/)
  await page.getByText('How Genie got here: 3 steps').click()
  assert.match(await page.locator('.trace ol').innerText(), /Looked through restaurants\s+Biryani, open now, in Hyderabad · \d+ places?[\s\S]*Added to your cart[\s\S]*Prepared your order for review/)
  assert.doesNotMatch(await page.locator('main').innerText(), /search_restaurants|add_to_cart|preview_order|dishQuery|confirmationId|tool call/i)
  await page.getByRole('link', { name: 'Review first' }).click()
  await page.getByRole('button', { name: /^Confirm order/ }).click()
  await page.locator('.timeline').waitFor()
  await page.goto(`${base}#/genie`)
  await page.locator('.earlier a').first().click()
  await page.locator('.track-card').waitFor()
  // The exact calls are for developers, who switch them on.
  assert.equal(await page.getByText('3 tool calls').count(), 0)
  const chat = page.url()
  await page.goto(`${base}#/developer`)
  await page.getByRole('switch', { name: /exact tool names/ }).check()
  await page.goto(chat)
  await page.getByText('3 tool calls').click()
  assert.match(await page.locator('.trace ol').innerText(), /search_restaurants.*dishQuery: biryani[\s\S]*add_to_cart[\s\S]*preview_order/)
  await page.context().close()
})

const orderByChat = ({ outputs }: ScriptContext) =>
  outputs.length === 0 ? { tools: [{ name: 'search_restaurants', args: { city: 'Hyderabad', dishQuery: 'biryani', openNow: true } }] }
  : outputs.length === 1 ? { tools: [{ name: 'add_to_cart', args: { dishId: outputs[0].restaurants[0].matchingDishes[0].id } }] }
  : outputs.length === 2 ? { tools: [{ name: 'preview_order' }] }
  : { text: 'Shall I place it?' }

test('Genie: the steps behind a reply are never empty, say why nothing changed, and are not shown when there were none', async () => {
  const token = await newUser()
  await fillCart(token, 1)
  const { dishId } = (await api('/api/cart', token)).items[0]
  const page = await openPage(token)
  await page.goto(`${base}#/genie`)
  const say = async (text: string) => { await page.getByLabel('Message Genie').fill(text); await page.keyboard.press('Enter'); await page.waitForFunction((n) => document.querySelectorAll('.log .turn, .log > [data-key]').length >= n, 1); await page.locator('[data-send]:not([data-busy])').waitFor() }
  // The reported case: the model tries the same change again and again although the message asks for none.
  script = ({ outputs }) => (outputs.length < 5 ? { tools: [{ name: 'add_to_cart', args: { dishId, quantity: 1 } }] } : outputs.length === 5 ? { tools: [{ name: 'view_cart' }] } : { text: 'Which dish would you like?' })
  await say('kuch accha dikhao')
  const trace = page.locator('.trace')
  await page.getByText('How Genie got here: 2 steps').waitFor()
  const check = async () => {
    assert.equal(await trace.locator('li').count(), 0, 'closed, the page holds no numbered entries without text')
    await trace.locator('summary').click()
    await trace.locator('li').first().waitFor()
    assert.deepEqual((await trace.locator('li').allInnerTexts()).map((text) => text.replace(/\s+/g, ' ')), ['Adding to your cart Nothing changed. Genie checks with you first.', `Checked your cart 1 dish, total ₹${(await api('/api/cart', token)).total}`])
    assert.doesNotMatch(await page.locator('.log').innerText(), /CUSTOMER_|add_to_cart|dishId|undefined|\bnull\b/)
    await trace.locator('summary').click()
    await trace.locator('li').first().waitFor({ state: 'detached' })
  }
  await check()
  await page.reload()
  await trace.waitFor()
  await check()
  // No tools, no steps. Records that are broken are left out as well.
  script = () => ({ text: 'Namaste! What do you feel like?' })
  await say('hello')
  await page.locator('.log').getByText('Namaste! What do you feel like?').waitFor()
  assert.equal(await trace.count(), 1)
  await page.route('**/api/genie/conversations/*', async (route) => {
    const response = await route.fetch(), body = await response.json()
    for (const message of body.messages) if (message.toolCalls) message.toolCalls = [null, {}, { id: 'x', name: 'view_cart' }, { id: 'y', name: 'unknown_tool', ok: true, summary: 'secret detail' }]
    await route.fulfill({ response, json: body })
  })
  await page.reload()
  await page.locator('.log').getByText('Namaste! What do you feel like?').waitFor()
  assert.equal(await trace.count(), 0)
  await page.context().close()
})

test('Genie: a Hinglish customer adds, changes the quantity both ways and only then orders, each once', async () => {
  const token = await newUser()
  const [place] = await fillCart(token, 1)
  const item = (await api('/api/cart', token)).items[0]
  assert.ok(place.id)
  const page = await openPage(token)
  await page.goto(`${base}#/genie`)
  const quantity = async () => (await api('/api/cart', token)).items[0]?.quantity
  const say = async (text: string) => { await page.getByLabel('Message Genie').fill(text); await page.keyboard.press('Enter') }
  const set = (count: number) => ({ tools: [{ name: 'update_cart_item', args: { dishId: item.dishId, quantity: count } }] })
  script = ({ outputs }) => (outputs.length === 0 ? { tools: [{ name: 'add_to_cart', args: { dishId: item.dishId, quantity: 1 } }] } : outputs.length === 1 ? set(2) : outputs.length === 2 ? { tools: [{ name: 'preview_order' }] } : { text: 'Quantity 2 ho gayi. Kya main yeh order place kar doon?' })
  await say(`Existing ${item.name} ki quantity 2 kar do. Sirf ek baar add karna. Order place mat karna.`)
  await page.locator('.log').getByText('Quantity 2 ho gayi.').waitFor()
  assert.equal(await quantity(), 2)
  assert.equal(await page.getByRole('link', { name: 'Review first' }).count(), 0, 'nothing is offered for approval')
  assert.doesNotMatch(await page.locator('.log').innerText(), /place kar doon|traces|check nahi/)
  assert.match(await page.getByLabel('Cart beside the chat').innerText(), /× ?2|2 ?×/)
  // On a phone the strip above the chat shows the total as clearly as the number of dishes.
  await page.setViewportSize({ width: 390, height: 844 })
  assert.deepEqual(await page.locator('.cart-strip b').first().evaluate((b) => { const p = b.querySelector('.roll')!; return [getComputedStyle(p).color === getComputedStyle(b).color, Math.abs(p.getBoundingClientRect().bottom - b.getBoundingClientRect().bottom) < 3] }), [true, true])
  await page.setViewportSize({ width: 1360, height: 860 })
  script = () => ({ text: 'Kya aap quantity 1 karna chahte hain?' })
  await say('Quantity 1 kar do. Order place mat karna.')
  await page.locator('.log').getByText(/Aapke cart mein .* se 1 × /).waitFor()
  assert.equal(await quantity(), 1)
  script = ({ outputs }) => (outputs.length === 0 ? { tools: [{ name: 'preview_order' }] } : { text: 'Aapka order taiyaar hai. Kya main yeh order place kar doon?' })
  await say('Ab order taiyaar karo, place the order')
  await page.getByRole('link', { name: 'Review first' }).waitFor()
  assert.equal((await api('/api/orders', token)).orders.length, 0)
  await page.getByRole('link', { name: 'Review first' }).click()
  await page.getByRole('button', { name: /^Confirm order/ }).click()
  await page.locator('.timeline').waitFor()
  const { orders } = await api('/api/orders', token)
  assert.deepEqual(orders.map((o: any) => o.items.map((i: any) => i.quantity)), [[1]])
  await page.context().close()
})

test('Genie: an allergy it cannot check gets its own question, and one it can is saved only when asked', async () => {
  const token = await newUser()
  const page = await openPage(token)
  await page.goto(`${base}#/genie`)
  const say = async (text: string) => { await page.getByLabel('Message Genie').fill(text); await page.getByRole('button', { name: 'Send' }).click() }
  script = ({ outputs }) => outputs.length === 0 ? { tools: [{ name: 'search_restaurants', args: { openNow: true, limit: 1 } }] }
    : outputs.length === 1 ? { tools: [{ name: 'add_to_cart', args: { dishId: outputs[0].restaurants[0].matchingDishes[0].id, quantity: 1 } }] }
    : outputs.length === 2 ? { tools: [{ name: 'preview_order' }] } : { text: 'Ready. Shall I place this order?' }
  await say("I'm allergic to sesame, order me something good")
  await page.getByRole('button', { name: 'Yes, place it' }).waitFor()
  assert.equal(await page.getByRole('link', { name: 'Review first' }).count(), 0, 'the review page cannot place this order')
  await page.getByRole('button', { name: 'Yes, place it' }).click()
  await page.getByText('Do you want to place this order anyway?').first().waitFor()
  assert.equal((await api('/api/orders', token)).orders.length, 0)
  assert.equal(await page.getByRole('link', { name: 'Review first' }).count(), 0)
  await page.getByRole('button', { name: /^Yes, I.m sure$/ }).click()
  await page.locator('.track-card').waitFor()
  assert.equal((await api('/api/orders', token)).orders.length, 1)

  await say("I'm allergic to peanuts")
  await page.getByText('Do you want me to save this allergy to your profile too?').first().waitFor()
  assert.equal(await page.locator('.trace').filter({ hasText: 'profile_question' }).count(), 0, 'not shown as a tool call')
  await say('yes')
  await page.getByText('Your profile now says to avoid peanut').first().waitFor()
  await page.goto(`${base}#/account`)
  assert.equal(await page.getByLabel('Peanut').isChecked(), true)
  await page.context().close()
})

/** Batch 1, B-02 and B-03: a rule told to Genie is never shown as a saved preference, and no label promises that a dish fits or is safe. */
const PEANUT_PLACE = () => {
  const { restaurants, dishes } = loadDataset()
  for (const place of restaurants.filter((r) => r.city === 'Hyderabad' && r.is_open)) {
    const menu = dishes.filter((d) => d.restaurant_id === place.id)
    const [peanut, plain] = [menu.find((d) => (d.allergens as string[]).includes('peanut')), menu.find((d) => d.allergens.length === 0)]
    if (peanut && plain) return { place, peanut, plain }
  }
  throw new Error('no such restaurant')
}
const tellGenie = async (token: string, message: string) => { script = () => ({ text: 'Noted.' }); await api('/api/genie/chat', token, 'POST', { message }) }
const PROMISES = /fits your preferences|food that fits you\b|\bsafe for you\b|allergen-free/i

test('screens: a rule only told to Genie is not called a saved preference on Explore or a menu', async () => {
  const { place, plain } = PEANUT_PLACE()
  const token = await newUser()
  await tellGenie(token, 'Peanuts could kill me.')
  const page = await openPage(token)
  await page.goto(`${base}#/explore`)
  await page.locator('.cards .card').first().waitFor()
  const fits = await page.locator('.fits').innerText()
  assert.match(fits, /saved preferences: veg and non-veg/i)
  assert.match(fits, /told Genie/)
  assert.doesNotMatch(await page.locator('body').innerText(), PROMISES)
  await page.getByRole('button', { name: 'Price, time and order' }).click()
  assert.match(await page.locator('dialog[open]').innerText(), /saved diet and allergens.*told Genie/is)
  await page.keyboard.press('Escape')
  await page.getByLabel('Search a dish or restaurant').fill('zzzz')
  await page.getByRole('button', { name: 'Search', exact: true }).click()
  await page.getByText(/fits this search, your saved preferences and what you told Genie/).waitFor()

  await page.goto(`${base}#/restaurant/${place.id}`)
  await page.getByText(/on this menu (?:is|are) left out/).waitFor()
  assert.match(await page.locator('.note', { hasText: 'left out' }).innerText(), /saved preferences or what you told Genie/)
  const dish = plain.name.replace(/ \((?:Regular|Large|Special|Combo)\)$/, '')
  await page.getByRole('button', { name: `Choose ${dish}`, exact: true }).click()
  const chooser = page.locator('dialog[open] .chooser')
  for (let i = 0; i < 2; i++) {
    const text = await chooser.innerText()
    assert.doesNotMatch(text, PROMISES)
    assert.match(text, /(?:No listed allergens|Contains [a-z, ]+)\. .*ask the restaurant/i)
    await page.getByRole('button', { name: /^One more/ }).click()
  }
  await page.context().close()
})

test('screens: what cannot be checked is said on Explore, a menu and the cart, and is not shown to friends', async () => {
  const { place, plain } = PEANUT_PLACE()
  const token = await newUser()
  await api('/api/cart/items', token, 'POST', { dishId: plain.id, restaurantId: place.id, quantity: 1 })
  const { group } = await api('/api/group', token, 'POST', {})
  await tellGenie(token, 'sesame could kill me')
  const page = await openPage(token)
  for (const screen of ['explore', `restaurant/${place.id}`, 'cart']) {
    await page.goto(`${base}#/${screen}`)
    const note = page.locator('[data-unchecked]')
    await note.waitFor()
    assert.match(await note.innerText(), /told Genie to avoid sesame/i, screen)
    assert.doesNotMatch(await note.innerText(), /saved|the customer/i, screen)
  }
  const friend = await openPage()
  await friend.goto(`${base}#/group/${group.code}`)
  await friend.getByRole('button', { name: 'Join' }).waitFor()
  assert.doesNotMatch(await friend.locator('body').innerText(), /sesame|told Genie|allergic/i)
  await page.context().close()
  await friend.context().close()
})

test('screens: the cart says which rule a dish breaks, the saved one or the one told to Genie', async () => {
  const { place, peanut } = PEANUT_PLACE()
  const said = await newUser()
  await api('/api/cart/items', said, 'POST', { dishId: peanut.id, restaurantId: place.id, quantity: 1 })
  await tellGenie(said, 'Leave out peanuts.')
  const page = await openPage(said)
  await page.goto(`${base}#/cart`)
  await page.locator('.warn-text').waitFor()
  assert.match(await page.locator('.warn-text').innerText(), /peanut.*told Genie/i)
  assert.doesNotMatch(await page.locator('.warn-text').innerText(), /saved/i)
  assert.match(await page.locator('.note.warn').innerText(), /saved preferences or what you told Genie/)
  assert.equal(await page.getByRole('button', { name: 'Review order' }).isDisabled(), true)
  await page.context().close()

  const saved = await newUser()
  await api('/api/cart/items', saved, 'POST', { dishId: peanut.id, restaurantId: place.id, quantity: 1 })
  await api('/api/me', saved, 'PATCH', { allergens: ['peanut'] })
  const other = await openPage(saved)
  await other.goto(`${base}#/cart`)
  await other.locator('.warn-text').waitFor()
  assert.match(await other.locator('.warn-text').innerText(), /peanut.*saved allergens/i)
  assert.doesNotMatch(await other.locator('.warn-text').innerText(), /Genie/)
  await other.context().close()
})

test('screens: a group order does not call the host’s chat rules saved, or give them away', async () => {
  const { place, plain } = PEANUT_PLACE()
  const token = await newUser()
  await api('/api/cart/items', token, 'POST', { dishId: plain.id, restaurantId: place.id, quantity: 1 })
  const { group } = await api('/api/group', token, 'POST', {})
  await tellGenie(token, 'Peanuts could kill me.')
  const host = await openPage(token)
  await host.goto(`${base}#/cart`)
  assert.match(await host.locator('.group-panel').innerText(), /saved preferences and what you told Genie/)
  const friend = await openPage()
  await friend.goto(`${base}#/group/${group.code}`)
  const note = friend.locator('.note', { hasText: 'left out' })
  await note.waitFor()
  assert.doesNotMatch(await note.innerText(), /saved|Genie|peanut/i)
  assert.match(await note.innerText(), /ask the restaurant/i)
  await host.context().close()
  await friend.context().close()
})

test('spoken order: heard, answered aloud, placed with one tap on yes, and tracked live in the chat', async () => {
  const token = await newUser()
  script = orderByChat
  const page = await openPage(token)
  await page.goto(`${base}#/genie`)
  await page.getByRole('button', { name: 'Speak your request' }).click()
  await page.waitForTimeout(1200)
  // The fake microphone never pauses, so end the recording by tapping again.
  await page.getByRole('button', { name: 'Speak your request' }).click()
  await page.locator('.mine', { hasText: 'Order one biryani' }).waitFor()
  await page.getByRole('button', { name: 'Yes, place it' }).click()
  await page.locator('.track-card h3', { hasText: 'Waiting for the restaurant' }).waitFor()
  assert.ok(heard[0]! > 500, 'a real recording was sent')
  assert.ok(spoken.some((text) => text.includes('Shall I place it?')))
  const { orders } = await api('/api/orders', token)
  assert.equal(orders.length, 1)
  await simulateAdvanceOrder(connection.db, orders[0].id, {})
  await page.locator('.track-card h3', { hasText: 'Accepted' }).waitFor({ timeout: 3_000 })
  await page.reload()
  await page.locator('.track-card h3', { hasText: 'Accepted' }).waitFor()
  await page.context().close()
})

test('the usual is offered to a returning customer', async () => {
  const token = await newUser()
  await fillCart(token, 2)
  const preview = await api('/api/orders/preview', token, 'POST')
  await api(`/api/orders/confirmations/${preview.confirmationId}/approve`, token, 'POST', { kind: 'NORMAL', snapshotHash: preview.snapshotHash })
  await api('/api/orders', token, 'POST', { confirmationId: preview.confirmationId })
  const page = await openPage(token)
  await page.getByRole('heading', { name: 'Your usual?' }).waitFor()
  await page.locator('.usual .btn').click()
  await page.getByText(/added to your cart/).waitFor()
  assert.equal((await api('/api/cart', token)).items[0].quantity, 2)
  await page.goto(`${base}#/genie`)
  await page.getByRole('button', { name: /^My usual from/ }).waitFor()
  await page.context().close()
})

test('group order: a friend adds a dish on a phone, the host sees it live, places it, and the friend is told', async () => {
  const token = await newUser()
  await fillCart(token, 1)
  const host = await openPage(token)
  await host.goto(`${base}#/cart`)
  await host.getByRole('button', { name: 'Create a link' }).click()
  const link = await host.getByLabel('Link for friends').inputValue()
  const friend = await openPage(undefined, 390, 844)
  await friend.goto(link)
  await friend.getByLabel('Your name').fill('<b>Asha</b>')
  await friend.getByRole('button', { name: 'Join' }).click()
  await friend.getByRole('button', { name: /^Add / }).first().click()
  await friend.locator('.menu-row .stepper').waitFor()
  await host.getByText('<b>Asha</b> × 1').waitFor({ timeout: 4_000 })
  await host.getByRole('button', { name: 'Review order' }).click()
  await host.getByRole('button', { name: /^Confirm order/ }).click()
  await host.locator('.timeline').waitFor()
  await friend.getByRole('heading', { name: 'Ordered!' }).waitFor({ timeout: 8_000 })
  await friend.goto(`${base}#/group/AAAAAAAAAAAAAAAAAAAAAA`)
  await friend.getByText('This link isn’t valid').waitFor()
  await host.context().close()
  await friend.context().close()
})

test('Genie: model text cannot inject markup, and a failure offers a retry that works', async () => {
  const token = await newUser()
  const page = await openPage(token)
  await page.goto(`${base}#/genie`)
  script = () => { throw new Error('provider down') }
  await page.getByLabel('Message Genie').fill('hello')
  await page.keyboard.press('Enter')
  const retry = page.getByRole('button', { name: 'Try again' })
  await retry.waitFor()
  script = () => ({ text: '<img src=x onerror="window.pwned=1"> **Hello**' })
  await retry.click()
  await page.locator('.reply b', { hasText: 'Hello' }).waitFor()
  assert.equal(await page.evaluate(() => (window as any).pwned), undefined)
  assert.equal(await page.locator('.mine').count(), 1)
  await page.context().close()
})

test('Genie: a dropped connection still ends with the saved reply', async () => {
  const token = await newUser()
  script = async () => {
    await new Promise((resolve) => setTimeout(resolve, 700))
    return { text: 'Finished on the server.' }
  }
  const page = await openPage(token)
  await page.goto(`${base}#/genie`)
  // Let the turn start, then deliver only its first event, as a cut connection would.
  await page.route('**/api/genie/chat*', async (route) => {
    const response = await route.fetch()
    await route.fulfill({ response, body: (await response.text()).split('\n\n')[0] + '\n\n' })
  })
  await page.getByLabel('Message Genie').fill('hello')
  await page.keyboard.press('Enter')
  await page.getByText('Finished on the server.').first().waitFor({ timeout: 15_000 })
  await page.context().close()
})

test('Genie: what the model provider says about a failure is not shown to the customer', async () => {
  const page = await openPage(await newUser())
  await page.goto(`${base}#/genie`)
  const theirs = 'Sarvam rejected the request: insufficient_quota_error. Add credits in the dashboard.'
  for (const code of ['LLM_REQUEST_FAILED', 'LLM_PROVIDER_ERROR', 'LLM_UNAVAILABLE', 'LLM_STREAM_ERROR', 'LLM_PROVIDER_KEY_MISMATCH']) {
    await page.route('**/api/genie/chat*', (route) => route.fulfill({
      status: 200, headers: { 'content-type': 'text/event-stream' },
      body: `data: ${JSON.stringify({ type: 'error', error: { code, message: theirs } })}\n\n`,
    }))
    const before = await page.locator('.note.warn').count()
    await page.getByLabel('Message Genie').fill(`hello ${code}`)
    await page.keyboard.press('Enter')
    const note = page.locator('.note.warn').nth(before)
    await note.waitFor({ timeout: 10_000 })
    assert.match(await note.innerText(), /browse and order as usual/, code)
    assert.doesNotMatch(await page.locator('body').innerText(), /Sarvam|quota|dashboard/i, code)
    await page.unroute('**/api/genie/chat*')
  }
  await page.context().close()
})

test('expired sessions, unknown orders and empty states lead somewhere useful', async () => {
  const page = await openPage(await newUser(), 390, 844)
  for (const [address, text] of [
    ['#/cart', 'Nothing here yet'], ['#/orders', 'No orders yet'], ['#/orders/unknown', 'We can’t find that order'],
    ['#/review/11111111-2222-4333-8444-555555555555', 'no longer available'],
  ]) {
    await page.goto(base + address)
    await page.getByText(text!).first().waitFor()
  }
  await page.evaluate(() => localStorage.setItem('twiggy.session', 'tg_expired'))
  await page.goto(`${base}#/account`)
  await page.goto(`${base}#/orders`)
  await page.getByRole('heading', { name: 'Welcome back' }).waitFor()
  await page.context().close()
})

test('no screen scrolls sideways from 320 to 1920 pixels, and every control has a name', async () => {
  const token = await newUser()
  await fillCart(token, 1)
  const page = await openPage(token)
  for (const width of [320, 375, 390, 430, 768, 1024, 1440, 1920]) {
    await page.setViewportSize({ width, height: 800 })
    for (const address of ['#/explore', '#/restaurant/R058', '#/cart', '#/review', '#/genie', '#/orders', '#/account', '#/developer', '#/credits']) {
      await page.goto(base + address)
      await page.waitForTimeout(150)
      // Measure the finished page, not its placeholders.
      await page.waitForFunction(() => document.querySelector('main h1') && !document.querySelector('main .skeleton'))
      const found = await page.evaluate(() => ({
        overflow: document.documentElement.scrollWidth - innerWidth,
        unnamed: [...document.querySelectorAll('button, a, input, select, textarea')].filter((el) => {
          const input = el as HTMLInputElement
          return !(el.textContent?.trim() || el.getAttribute('aria-label') || input.labels?.length)
        }).length,
        headings: document.querySelectorAll('h1').length,
        // A label that does not fit its own control, or a control past the edge of a page that does not scroll there.
        clipped: [...document.querySelectorAll('a, button')].filter((el) => {
          const box = el.getBoundingClientRect()
          if (!box.width || el.closest('.sr, .skip')) return false
          let scroller = el.parentElement
          while (scroller && !/auto|scroll/.test(getComputedStyle(scroller).overflowX)) scroller = scroller.parentElement
          return el.scrollWidth > el.clientWidth + 2 && getComputedStyle(el).display !== 'inline' || (!scroller && (box.left < -1 || box.right > innerWidth + 1))
        }).map((el) => el.textContent?.trim()),
      }))
      assert.deepEqual(found, { overflow: 0, unnamed: 0, headings: 1, clipped: [] }, `${address} at ${width}px`)
    }
  }
  await page.context().close()
})

/** Independent browser QA, 24 December: QA-01 to QA-06. */
const shownRupees = (text: string) => Number(text.replace(/[₹,]/g, ''))

test('QA-01: "Lowest price" lists restaurants by their cheapest dish, page after page', async () => {
  const token = await newUser({ diet: 'veg', allergens: ['peanut'], city: 'Bengaluru' })
  const page = await openPage(token)
  await page.getByRole('button', { name: 'Price, time and order' }).click()
  await page.locator('dialog[open] .choice', { hasText: 'Lowest price' }).click()
  await page.getByRole('button', { name: 'Show restaurants' }).click()
  await page.locator('dialog').waitFor({ state: 'detached' })
  await page.locator('.cards .card').first().waitFor()
  const more = page.getByRole('button', { name: 'Show more' })
  while (await more.count()) {
    const before = await page.locator('.cards .card').count()
    await more.click()
    await page.waitForFunction((n) => document.querySelectorAll('.cards .card').length > n, before)
  }
  const cards = await page.locator('.cards a.card').evaluateAll((list) => list.map((el) => ({
    id: el.getAttribute('href')!.split('/').pop()!, prices: [...el.querySelectorAll('.mini .num')].map((n) => n.textContent!),
  })))
  assert.ok(cards.length > 12, 'more than one page was checked')
  const lead = cards.map((card) => shownRupees(card.prices[0]!))
  assert.deepEqual(lead, [...lead].sort((a, b) => a - b), 'the first price on each card rises down the list')
  // The price on the card is the real lowest one that this customer can order there.
  for (const card of cards) {
    const { items } = await api(`/api/restaurants/${card.id}/menu`, token)
    assert.equal(shownRupees(card.prices[0]!) * 100, Math.min(...items.map((d: any) => d.pricePaise)), card.id)
  }
  await page.context().close()
})

test('QA-02: Genie shows an Add card for each option it wrote, in that order, and for nothing else', async () => {
  const token = await newUser({ diet: 'veg', allergens: ['peanut'], city: 'Bengaluru' })
  const id = (name: string) => loadDataset().restaurants.find((r) => r.name === name)!.id
  // The reply the QA run received. Urban Junction 109 also sells a Pav Bhaji for ₹92, which Genie did not mention.
  script = ({ outputs }) => outputs.length === 0
    ? { tools: ['Urban Junction 109', 'Dosa Junction 97', 'Urban Co 37'].map((name) => ({ name: 'get_menu', args: { restaurantId: id(name) } })) }
    : { text: 'Here are a few more spicy veg options under ₹300 total:\n\n1. **Chole Bhature** at Dosa Junction 97 — ₹228 before delivery (total ~₹258), spice level 3, ETA 42 min, rating 4.4.\n2. **Pav Bhaji (Combo)** at Urban Co 37 — ₹170 before delivery (total ~₹200), spice level 4, ETA 43 min, rating 4.2.\n3. **Pani Puri (Regular)** at Urban Junction 109 — ₹92 before delivery (total ~₹122), spice level 3, ETA 23 min, rating 4.0.\n\nWhich one would you like?' }
  const page = await openPage(token)
  await page.goto(`${base}#/genie`)
  await page.getByLabel('Message Genie').fill('Show me alternatives.')
  await page.keyboard.press('Enter')
  await page.getByText('Which one would you like?').first().waitFor()
  await page.locator('.suggestions .btn').first().waitFor()
  const names = await page.locator('.suggestions .btn').evaluateAll((list) => list.map((el) => el.getAttribute('aria-label')))
  assert.deepEqual(names, [
    'Add Chole Bhature from Dosa Junction 97', 'Add Pav Bhaji (Combo) from Urban Co 37', 'Add Pani Puri (Regular) from Urban Junction 109',
  ])
  // The second card adds the second written option.
  await page.locator('.suggestions .btn').nth(1).click()
  await page.getByText(/added to your cart/).waitFor()
  const cart = await api('/api/cart', token)
  assert.deepEqual([cart.restaurant.name, cart.items[0].name, cart.items[0].unitPricePaise], ['Urban Co 37', 'Pav Bhaji (Combo)', 17000])
  await page.context().close()
})

test('QA-03: options of one dish never share a label, and identical rows are offered once', async () => {
  const { restaurants } = loadDataset()
  const open = async (page: Page, place: { id: string }, dish: string) => {
    await page.goto(`${base}#/restaurant/${place.id}`)
    await page.getByRole('button', { name: `Choose ${dish}`, exact: true }).click()
    const labels = await page.locator('dialog[open] .option b').allInnerTexts()
    await page.keyboard.press('Escape')
    await page.locator('dialog').waitFor({ state: 'detached' })
    return labels
  }
  const page = await openPage(await newUser({ diet: 'veg', allergens: ['peanut'], city: 'Bengaluru' }))
  for (const [name, dish] of [['Royal Darbar 61', 'Pani Puri'], ['Chaat Hub 1', 'Idli Sambar']] as const) {
    const labels = await open(page, restaurants.find((r) => r.name === name)!, dish)
    assert.ok(labels.length > 1)
    assert.equal(new Set(labels).size, labels.length, `${name}: ${labels.join(' | ')}`)
    assert.ok(labels.every((label) => /^(?:Classic|Regular|Large|Special|Combo)\b/.test(label)), 'the size from the menu stays')
  }
  await page.context().close()
  const place = restaurants.find((r) => r.id === 'R031')!
  const other = await openPage(await newUser({ city: place.city }))
  const chikki = await open(other, place, 'Peanut Chikki')
  assert.equal(new Set(chikki).size, chikki.length, chikki.join(' | '))
  await other.context().close()
})

/** A finished order from one restaurant with two dishes, and another restaurant to fill a cart from. */
async function pastOrder(token: string) {
  const { restaurants } = await api('/api/restaurants?city=Hyderabad&openNow=true&limit=2', token)
  const [from, other] = restaurants
  const dishes = from.matchingDishes.slice(0, 2)
  for (const [i, dish] of dishes.entries()) await api('/api/cart/items', token, 'POST', { restaurantId: from.id, dishId: dish.id, quantity: i + 1 })
  const preview = await api('/api/orders/preview', token, 'POST')
  await api(`/api/orders/confirmations/${preview.confirmationId}/approve`, token, 'POST', { kind: 'NORMAL', snapshotHash: preview.snapshotHash })
  const { order } = await api('/api/orders', token, 'POST', { confirmationId: preview.confirmationId })
  await api(`/api/orders/${order.id}/cancel`, token, 'POST', { reason: 'test' })
  const contents = async () => {
    const cart = await api('/api/cart', token)
    return { restaurant: cart.restaurant?.id ?? null, items: Object.fromEntries(cart.items.map((i: any) => [i.dishId, i.quantity])) }
  }
  const ordered = { restaurant: from.id, items: { [dishes[0].id]: 1, [dishes[1].id]: 2 } }
  return { order, from, other, dishes, contents, ordered }
}
/** Answers the numbered adds to the cart (from 1) with 503, as an unavailable server would. */
async function failAdds(page: Page, fails: (n: number) => boolean) {
  let n = 0
  await page.route('**/api/cart/items', async (route) => {
    if (route.request().method() === 'POST' && fails(++n)) {
      return route.fulfill({ status: 503, contentType: 'application/json', body: JSON.stringify({ error: { code: 'UNAVAILABLE', message: 'Service unavailable' } }) })
    }
    await route.continue()
  })
}
const againProblem = (page: Page) => page.locator('[data-again-error]')

test('QA-04: a failed "Order again" with an empty cart stays on the order, says so, and the retry works', async () => {
  const token = await newUser()
  const { order, contents, ordered } = await pastOrder(token)
  const page = await openPage(token)
  await page.goto(`${base}#/orders/${order.id}`)
  // The second dish fails, so a half-filled cart must not be left behind either.
  await failAdds(page, (n) => n === 2)
  await page.getByRole('button', { name: 'Order again' }).click()
  await againProblem(page).waitFor()
  assert.equal(new URL(page.url()).hash, `#/orders/${order.id}`)
  const text = await againProblem(page).innerText()
  assert.match(text, /couldn’t/)
  assert.doesNotMatch(text, /no longer|503|UNAVAILABLE|undefined/i, 'a server problem is not blamed on the dishes, and nothing technical is shown')
  assert.deepEqual(await contents(), { restaurant: null, items: {} })
  // It stays until it is dealt with, unlike a passing message.
  await page.waitForTimeout(4500)
  assert.equal(await againProblem(page).isVisible(), true)
  await againProblem(page).getByRole('button', { name: 'Try again' }).click()
  await page.getByRole('heading', { name: 'Your cart' }).first().waitFor()
  assert.equal(new URL(page.url()).hash, '#/cart')
  assert.deepEqual(await contents(), ordered)
  assert.equal((await api('/api/orders', token)).orders.length, 1, 'nothing was ordered')
  await page.context().close()
})

for (const [when, fails] of [['at once', () => true], ['after the old cart was cleared', (n: number) => n === 4]] as const) {
  test(`QA-04: when "Order again" fails ${when}, the cart from another restaurant is still there`, async () => {
    const token = await newUser()
    const { order, other, contents, ordered } = await pastOrder(token)
    for (const [i, dish] of other.matchingDishes.slice(0, 2).entries()) await api('/api/cart/items', token, 'POST', { restaurantId: other.id, dishId: dish.id, quantity: i + 2 })
    const kept = await contents()
    const page = await openPage(token)
    await page.goto(`${base}#/orders/${order.id}`)
    await failAdds(page, fails)
    await page.getByRole('button', { name: 'Order again' }).click()
    await page.getByRole('button', { name: 'Replace it' }).click()
    await againProblem(page).waitFor()
    assert.match(await againProblem(page).innerText(), /your cart is as it was/i)
    assert.deepEqual(await contents(), kept)
    await page.unroute('**/api/cart/items')
    await againProblem(page).getByRole('button', { name: 'Try again' }).click()
    await page.getByRole('button', { name: 'Replace it' }).click()
    await page.waitForFunction(() => location.hash === '#/cart')
    assert.deepEqual(await contents(), ordered)
    await page.context().close()
  })
}

test('QA-04: when an outage lasts and the old cart cannot be put back, the page says so and the retry still works', async () => {
  const token = await newUser()
  const { order, other, contents, ordered } = await pastOrder(token)
  await api('/api/cart/items', token, 'POST', { restaurantId: other.id, dishId: other.matchingDishes[0].id, quantity: 1 })
  const page = await openPage(token)
  await page.goto(`${base}#/orders/${order.id}`)
  await failAdds(page, (n) => n >= 3)
  await page.getByRole('button', { name: 'Order again' }).click()
  await page.getByRole('button', { name: 'Replace it' }).click()
  await againProblem(page).waitFor()
  const text = await againProblem(page).innerText()
  assert.match(text, /couldn’t put your earlier cart back/)
  assert.doesNotMatch(text, /as it was/)
  await page.unroute('**/api/cart/items')
  await againProblem(page).getByRole('button', { name: 'Try again' }).click()
  await page.waitForFunction(() => location.hash === '#/cart')
  assert.deepEqual(await contents(), ordered)
  await page.context().close()
})

test('QA-04: "Order again" replaces a cart from the same restaurant, or leaves it alone when it fails', async () => {
  const token = await newUser()
  const { order, from, dishes, contents, ordered } = await pastOrder(token)
  const { items } = await api(`/api/restaurants/${from.id}/menu`, token)
  const extra = items.find((d: any) => !dishes.some((o: any) => o.id === d.id))
  // One dish that is also in the order, with another quantity, and one that is not.
  await api('/api/cart/items', token, 'POST', { restaurantId: from.id, dishId: dishes[0].id, quantity: 5 })
  await api('/api/cart/items', token, 'POST', { restaurantId: from.id, dishId: extra.id, quantity: 3 })
  const kept = await contents()
  const page = await openPage(token)
  await page.goto(`${base}#/orders/${order.id}`)
  await failAdds(page, (n) => n === 1)
  await page.getByRole('button', { name: 'Order again' }).click()
  await page.getByRole('button', { name: 'Replace it' }).click()
  await againProblem(page).waitFor()
  assert.deepEqual(await contents(), kept)
  await againProblem(page).getByRole('button', { name: 'Try again' }).click()
  await page.getByRole('button', { name: 'Keep my cart' }).click()
  await page.locator('dialog').waitFor({ state: 'detached' })
  assert.deepEqual(await contents(), kept, 'declining changes nothing')
  await page.locator('[data-action=again]').last().click()
  await page.getByRole('button', { name: 'Replace it' }).click()
  await page.waitForFunction(() => location.hash === '#/cart')
  assert.deepEqual(await contents(), ordered)
  await page.context().close()
})

test('QA-04: "Order again" keeps to the saved allergens and says which dish was left out', async () => {
  const { place, peanut, plain } = PEANUT_PLACE()
  const token = await newUser()
  for (const dish of [peanut, plain]) await api('/api/cart/items', token, 'POST', { restaurantId: place.id, dishId: dish.id, quantity: 1 })
  const preview = await api('/api/orders/preview', token, 'POST')
  await api(`/api/orders/confirmations/${preview.confirmationId}/approve`, token, 'POST', { kind: 'NORMAL', snapshotHash: preview.snapshotHash })
  const { order } = await api('/api/orders', token, 'POST', { confirmationId: preview.confirmationId })
  await api(`/api/orders/${order.id}/cancel`, token, 'POST', { reason: 'test' })
  await api('/api/me', token, 'PATCH', { allergens: ['peanut'] })
  const page = await openPage(token)
  await page.goto(`${base}#/orders/${order.id}`)
  await page.getByRole('button', { name: 'Order again' }).click()
  await page.waitForFunction(() => location.hash === '#/cart')
  const said = page.locator('#toast.show')
  await said.waitFor()
  assert.ok((await said.innerText()).includes(peanut.name), 'the message is still there on the cart page')
  assert.deepEqual((await api('/api/cart', token)).items.map((i: any) => i.dishId), [plain.id])
  await page.context().close()
})

test('QA-05: the Genie message box is usable on narrow screens, with every control in reach', async () => {
  const token = await newUser()
  script = () => ({ text: 'Hello there.' })
  const page = await openPage(token)
  await page.goto(`${base}#/genie`)
  await page.getByRole('button', { name: 'Speak your request' }).waitFor()
  await page.getByRole('button', { name: 'Read replies aloud' }).waitFor()
  for (const [width, height, least] of [[320, 568, 220], [375, 667, 220], [768, 1024, 400]] as const) {
    await page.setViewportSize({ width, height })
    const seen = await page.evaluate(() => {
      const composer = document.querySelector('.composer')!
      const tabbar = document.querySelector('.tabbar')!.getBoundingClientRect()
      return {
        box: composer.querySelector('textarea')!.getBoundingClientRect().toJSON(), buttons: [...composer.querySelectorAll('button')].map((el) => el.getBoundingClientRect().toJSON()),
        floor: tabbar.height > 0 ? tabbar.top : innerHeight, overflow: document.documentElement.scrollWidth - innerWidth,
      }
    })
    assert.ok(seen.box.width >= least, `message box is ${seen.box.width}px at ${width}px`)
    assert.equal(seen.overflow, 0)
    assert.equal(seen.buttons.length, 3)
    const parts = [seen.box, ...seen.buttons]
    for (const part of parts) assert.ok(part.left >= 0 && part.right <= width && part.bottom <= seen.floor && part.height >= 44, `inside the screen at ${width}px: ${JSON.stringify(part)}`)
    for (const [i, a] of parts.entries()) {
      for (const b of parts.slice(i + 1)) assert.ok(a.right <= b.left + 0.5 || b.right <= a.left + 0.5 || a.bottom <= b.top + 0.5 || b.bottom <= a.top + 0.5, `nothing overlaps at ${width}px`)
    }
    await page.getByLabel('Message Genie').fill(`hello at ${width}`)
    await page.getByRole('button', { name: 'Send' }).click()
    await page.locator('.mine', { hasText: `hello at ${width}` }).waitFor()
    await page.getByRole('button', { name: 'Send' }).waitFor()
  }
  await page.context().close()
})

test('QA-06: reaching the Explore search box with the keyboard shows a clear focus ring', async () => {
  const token = await newUser()
  for (const [width, height] of [[1360, 860], [320, 568]] as const) {
    const page = await openPage(token, width, height)
    const input = page.getByLabel('Search a dish or restaurant')
    const ring = () => page.evaluate(() => {
      const [input, bar] = [document.querySelector('.search input')!, document.querySelector('.search')!]
      return [input, bar].map((el) => { const s = getComputedStyle(el); return s.outlineStyle === 'none' ? 0 : parseFloat(s.outlineWidth) })
    })
    assert.deepEqual(await ring(), [0, 0], 'no ring before focus')
    for (let i = 0; i < 20 && !(await input.evaluate((el) => el === document.activeElement)); i++) await page.keyboard.press('Tab')
    assert.equal(await input.evaluate((el) => el === document.activeElement), true)
    assert.ok(Math.max(...await ring()) >= 3, 'a ring at least 3px wide')
    await page.context().close()
  }
})

/** The redesigned interface: what must hold beyond the journeys above. */

test('redesign: the four sections are reachable on a computer and a phone, and the current one is marked', async () => {
  const token = await newUser()
  for (const [width, bar] of [[1360, '.tabs'], [390, '.tabbar']] as const) {
    const page = await openPage(token, width, 844)
    const links = page.locator(`${bar} a`)
    assert.deepEqual((await links.allInnerTexts()).map((t) => t.trim().replace(/\s+\d+$/, '')), ['Explore', 'Genie', 'Cart', bar === '.tabs' ? 'My Orders' : 'Orders'])
    for (const [i, address] of [[1, '#/genie'], [2, '#/cart'], [3, '#/orders'], [0, '#/explore']] as const) {
      await links.nth(i).click()
      await page.waitForFunction((hash) => location.hash === hash && document.querySelector('main h1'), address)
      await page.locator(`${bar} a[href="${address}"][aria-current="page"]`).waitFor()
      assert.equal(await page.locator(`${bar} [aria-current]`).count(), 1)
      assert.equal(await links.nth(i).getAttribute('aria-current'), 'page')
    }
    await page.context().close()
  }
})

test('redesign: quantity buttons keep the keyboard, follow the saved cart, and say when a change failed', async () => {
  const token = await newUser()
  await fillCart(token, 1)
  const page = await openPage(token)
  await page.goto(`${base}#/cart`)
  const more = page.getByRole('button', { name: /^One more/ })
  const shown = async (n: number) => {
    await page.waitForFunction((want) => document.querySelector('.stepper')?.textContent?.replace(/\D/g, '') === String(want), n)
    const cart = await api('/api/cart', token)
    assert.equal(cart.items[0].quantity, n)
    assert.equal(shownRupees(await page.locator('.bill-total b, .bill-total .num').first().innerText()) * 100, cart.totalPaise)
  }
  await more.focus()
  for (const n of [2, 3]) { await page.keyboard.press('Enter'); await shown(n) }
  assert.equal(await more.evaluate((el) => el === document.activeElement), true, 'focus stays on the button that was pressed')
  await page.route('**/api/cart/items/*', (route) => route.fulfill({ status: 503, contentType: 'application/json', body: JSON.stringify({ error: { code: 'UNAVAILABLE', message: 'Service unavailable' } }) }))
  await more.click()
  await page.locator('#toast.show').waitFor()
  await shown(3)
  await page.unroute('**/api/cart/items/*')
  await more.click()
  await shown(4)
  await page.getByRole('button', { name: /^Remove/ }).first().click()
  await page.locator('.empty').waitFor()
  assert.equal((await api('/api/cart', token)).items.length, 0)
  await page.context().close()
})

test('redesign: Genie over several turns, with dishes added, changed and removed from its cards', async () => {
  const token = await newUser()
  const page = await openPage(token, 390, 844)
  const say = async (text: string) => { await page.getByLabel('Message Genie').fill(text); await page.getByRole('button', { name: 'Send' }).click() }
  let offered: any[] = []
  script = ({ outputs }) => {
    if (outputs.length === 0) return { tools: [{ name: 'get_menu', args: { restaurantId: 'R058' } }] }
    offered = [...new Map<string, any>(outputs[0].items.map((d: any) => [d.name.split(' (')[0], d])).values()].slice(0, 2)
    return { text: offered.map((d, i) => `${i + 1}. **${d.name}** at ${outputs[0].restaurant.name}: ₹${Number(d.price)}, about ${d.etaMinutes} min`).join('\n') }
  }
  await page.goto(`${base}#/genie`)
  await say('What do they have?')
  await page.locator('.suggestion').nth(1).waitFor()
  assert.equal(await page.locator('.suggestion').count(), 2)
  const held = async () => Object.fromEntries((await api('/api/cart', token)).items.map((i: any) => [i.dishId, i.quantity]))
  for (const n of [0, 1]) {
    await page.locator('.suggestion').nth(n).getByRole('button', { name: /^Add / }).click()
    await page.locator('.suggestion').nth(n).locator('.stepper').waitFor()
  }
  assert.deepEqual(await held(), { [offered[0].id]: 1, [offered[1].id]: 1 })
  await page.locator('.suggestion').nth(1).getByRole('button', { name: /^One more/ }).click()
  await page.locator('.suggestion').nth(1).locator('.stepper', { hasText: '2' }).waitFor()
  await page.locator('.suggestion').nth(0).getByRole('button', { name: /^(One less|Remove)/ }).click()
  await page.locator('.suggestion').nth(0).getByRole('button', { name: /^Add / }).waitFor()
  assert.deepEqual(await held(), { [offered[1].id]: 2 })
  // A question back, then an answer in words: the earlier turns stay, and their cards make way for the new reply.
  script = () => ({ text: 'How spicy would you like it?' })
  await say('something else')
  await page.getByText('How spicy would you like it?').last().waitFor()
  assert.equal(await page.locator('.suggestion').count(), 2)
  // The hint changes once the reply has ended, just after its last words appear.
  await page.locator('textarea[placeholder="Reply to Genie"]').waitFor()
  // Only the server's own fixed questions get Yes and No buttons.
  assert.equal(await page.locator('.quick').count(), 0)
  script = ({ outputs }) => outputs.length === 0 ? { tools: [{ name: 'view_cart' }] }
    : outputs.length === 1 ? { tools: [{ name: 'update_cart_item', args: { dishId: outputs[0].items[0].dishId, quantity: 0 } }] } : { text: 'I took it out.' }
  await say('Mild. And empty my cart')
  await page.getByText('I took it out.').last().waitFor()
  assert.deepEqual(await held(), {})
  assert.equal(await page.locator('.mine').count(), 3)
  await page.locator('.cart-strip').waitFor({ state: 'detached' })
  await page.context().close()
})

test('redesign: a suggestion opened from Explore waits in the box until the customer sends it', async () => {
  const token = await newUser()
  let asked = 0
  script = () => { asked++; return { text: 'Sure.' } }
  const page = await openPage(token)
  const link = page.locator('.hero a[href*="ask="]').first()
  const words = (await link.innerText()).trim()
  await link.click()
  await page.waitForFunction((text) => document.querySelector('textarea')?.value === text, words)
  await page.waitForTimeout(400)
  assert.equal(asked, 0)
  await page.getByRole('button', { name: 'Send' }).click()
  await page.getByText('Sure.').last().waitFor()
  assert.equal(await page.locator('.mine').innerText(), words)
  assert.equal(asked, 1)
  await page.context().close()
})

test('redesign: the dish dialog fits every screen, keeps the keyboard inside, and gives it back', async () => {
  const token = await newUser()
  const page = await openPage(token)
  await page.goto(`${base}#/restaurant/R058`)
  for (const [width, height] of [[320, 568], [375, 667], [430, 932], [768, 1024], [1440, 900], [1920, 1080]] as const) {
    await page.setViewportSize({ width, height })
    const opener = page.getByRole('button', { name: /^Choose / }).first()
    await opener.focus()
    await page.keyboard.press('Enter')
    const dialog = page.locator('dialog[open]')
    await dialog.waitFor()
    // Until it has finished opening, however busy the computer is.
    await dialog.evaluate(async (el) => {
      for (let i = 0; i < 2; i++) await new Promise(requestAnimationFrame)
      await Promise.all(el.getAnimations().map((a) => a.finished))
    })
    const box = (await dialog.boundingBox())!
    assert.ok(box.x >= 0 && box.y >= 0 && box.x + box.width <= width + 0.5 && box.y + box.height <= height + 0.5, `fits ${width}x${height}: ${JSON.stringify(box)}`)
    const add = (await dialog.getByRole('button', { name: /^Add ·/ }).boundingBox())!
    assert.ok(add.y + add.height <= height && add.height >= 44, `Add is on screen at ${width}`)
    for (let i = 0; i < 14; i++) {
      await page.keyboard.press('Tab')
      assert.equal(await page.evaluate(() => document.activeElement === document.body || Boolean(document.activeElement?.closest('dialog'))), true)
    }
    await page.keyboard.press('Escape')
    await dialog.waitFor({ state: 'detached' })
    assert.equal(await opener.evaluate((el) => el === document.activeElement), true)
  }
  await page.context().close()
})

test('redesign: with reduced motion nothing keeps moving and nothing waits to appear', async () => {
  const token = await newUser()
  await fillCart(token, 1)
  const page = await openPage(token)
  await page.emulateMedia({ reducedMotion: 'reduce' })
  for (const address of ['#/explore', '#/restaurant/R058', '#/cart', '#/review', '#/genie', '#/orders']) {
    await page.goto(base + address)
    await page.reload()
    await page.locator('main h1').first().waitFor()
    // Placeholders breathe while something is really loading, however busy the computer is.
    await page.waitForFunction(() => !document.querySelector('main .skeleton'))
    await page.waitForTimeout(250)
    const found = await page.evaluate(() => ({
      moving: document.getAnimations().filter((a) => a.playState === 'running' && a.timeline === document.timeline).map((a) => (a as CSSAnimation).animationName),
      hidden: [...document.querySelectorAll('main, main .view, main li')].filter((el) => getComputedStyle(el).opacity !== '1').length,
    }))
    assert.deepEqual(found, { moving: [], hidden: 0 }, address)
  }
  await page.context().close()
})

test('redesign: every card on Explore shows without scrolling to it, and photos that fail become plain tiles', async () => {
  const token = await newUser()
  const page = await openPage(token)
  // Waits for the list to arrive and settle, without scrolling. A card that only shows on scrolling never would.
  await page.waitForFunction(() => { const list = [...document.querySelectorAll('.cards > li')]; return list.length >= 6 && list.every((el) => getComputedStyle(el).opacity === '1') })
  const cards = await page.evaluate(() => [...document.querySelectorAll('.cards > li')].map((el) => el.checkVisibility({ opacityProperty: true }) && getComputedStyle(el).opacity === '1'))
  assert.ok(cards.length >= 6 && cards.every(Boolean))
  await page.evaluate(async () => { for (let y = 0; y < document.body.scrollHeight; y += 300) { scrollTo(0, y); await new Promise((r) => setTimeout(r, 40)) } })
  await page.waitForFunction(() => [...document.images].every((i) => i.complete))
  const broken = () => page.evaluate(() => [...document.images].filter((i) => i.complete && i.naturalWidth === 0).length)
  assert.equal(await broken(), 0)
  await page.route('**/photos/**', (route) => route.abort())
  await page.goto(`${base}#/restaurant/R058`)
  await page.reload()
  await page.locator('.dish .tile').first().waitFor()
  assert.equal(await broken(), 0)
  await page.context().close()
})

test('redesign: Explore, a menu, the cart and My Orders each recover from a failed request', async () => {
  const token = await newUser()
  await fillCart(token, 1)
  const page = await openPage(token)
  const down = JSON.stringify({ error: { code: 'UNAVAILABLE', message: 'Service unavailable' } })
  for (const [address, request, good] of [
    ['#/explore', /\/api\/restaurants\?/, '.cards .card'], ['#/restaurant/R058', /\/api\/restaurants\/R058/, '.dish'],
    ['#/cart', /\/api\/cart$/, '.bill'], ['#/orders', /\/api\/orders$/, '.empty:not([role=alert]), .order-row'],
  ] as const) {
    await page.goto(`${base}#/account`)
    await page.route(request, (route) => route.fulfill({ status: 503, contentType: 'application/json', body: down }))
    await page.goto(base + address)
    await page.reload()
    const retry = page.getByRole('button', { name: 'Try again' })
    await retry.waitFor().catch(() => assert.fail(`no way to try again on ${address}`))
    await page.unroute(request)
    await retry.click()
    await page.locator(good).first().waitFor()
    assert.equal(await retry.count(), 0, address)
  }
  await page.context().close()
})

test('redesign: customer screens never show tool, model or developer wording', async () => {
  const token = await newUser()
  script = orderByChat
  const page = await openPage(token)
  await page.goto(`${base}#/genie`)
  await page.getByLabel('Message Genie').fill('order one biryani')
  await page.keyboard.press('Enter')
  await page.getByRole('button', { name: 'Yes, place it' }).waitFor()
  await page.getByText(/How Genie got here/).click()
  const chat = new URL(page.url()).hash
  for (const address of [chat, '#/explore', '#/restaurant/R058', '#/cart', '#/review', '#/orders', '#/account', '#/credits']) {
    await page.goto(base + address)
    await page.locator('main h1').first().waitFor({ state: 'attached' })
    await page.waitForTimeout(200)
    assert.doesNotMatch(await page.locator('body').innerText(), /\b(MCP|sarvam|groq|LLM|GPT|claude|bearer|api key|tool call|scenario|eval suite|undefined|NaN|null)\b|search_restaurants|add_to_cart|preview_order|\[object/i, address)
  }
  await page.context().close()
})

test('redesign: tracking shows only the steps the server recorded, and fills the table only on delivery', async () => {
  const token = await newUser()
  const { restaurants } = await api('/api/restaurants?city=Hyderabad&openNow=true&limit=1', token)
  await api('/api/cart/items', token, 'POST', { restaurantId: restaurants[0].id, dishId: restaurants[0].matchingDishes[0].id, quantity: 1 })
  const preview = await api('/api/orders/preview', token, 'POST')
  await api(`/api/orders/confirmations/${preview.confirmationId}/approve`, token, 'POST', { kind: 'NORMAL', snapshotHash: preview.snapshotHash })
  const { order } = await api('/api/orders', token, 'POST', { confirmationId: preview.confirmationId })
  const page = await openPage(token, 390, 844)
  await page.goto(`${base}#/orders/${order.id}`)
  let bowls = 0
  for (const [i, status] of ['PLACED', 'ACCEPTED', 'PREPARING', 'OUT_FOR_DELIVERY', 'DELIVERED'].entries()) {
    if (i > 0) await simulateAdvanceOrder(connection.db, order.id)
    await page.waitForFunction((n) => document.querySelectorAll('.timeline time').length === n, i + 1)
    assert.equal((await api(`/api/orders/${order.id}`, token)).order.status, status)
    assert.equal(await page.locator('.timeline li.next').count(), 4 - i)
    // On a phone the picture sits beside the text: it must never cover a step or its time.
    assert.equal(await page.evaluate(() => {
      const picture = Math.max(...[...document.querySelectorAll('.track-hero .thali, .track-hero .bowl')].map((el) => el.getBoundingClientRect().bottom))
      return document.querySelector('.timeline')!.getBoundingClientRect().top >= picture - 1
    }), true, `the picture is clear of the steps at ${status}`)
    const served = await page.locator('.thali .served').count()
    assert.ok(served > bowls && (served === 7) === (status === 'DELIVERED'), `${served} bowls at ${status}`)
    bowls = served
  }
  await page.context().close()
})

test('redesign: a menu has a heading while it loads, and placeholders cannot be mistaken for buttons', async () => {
  const token = await newUser()
  const page = await openPage(token)
  let release = () => {}
  const held = new Promise<void>((resolve) => { release = resolve })
  await page.route(/\/api\/restaurants/, async (route) => { await held; await route.continue() })
  await page.reload()
  await page.locator('main .skeleton').first().waitFor()
  assert.equal(await page.locator('.craving, a.card').count(), 0)
  await page.goto(`${base}#/restaurant/R058`)
  await page.locator('.screen-restaurant .skeleton').first().waitFor()
  assert.equal(await page.locator('main h1').count(), 1)
  release()
  await page.locator('.dish').first().waitFor()
  assert.equal(await page.locator('main h1').count(), 1)
  await page.context().close()
})

/** What is wrong with the colours on screen: pale surfaces, and text that is hard to read on what is really behind it. */
const colourFaults = (page: Page) => page.evaluate(() => {
  const c = document.createElement('canvas').getContext('2d', { willReadFrequently: true })!
  const rgb = (value: string) => { c.clearRect(0, 0, 1, 1); c.fillStyle = value; c.fillRect(0, 0, 1, 1); return [...c.getImageData(0, 0, 1, 1).data] as [number, number, number, number] }
  const lum = (v: readonly number[]) => { const f = (x: number) => ((x /= 255) <= 0.03928 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4); return 0.2126 * f(v[0]!) + 0.7152 * f(v[1]!) + 0.0722 * f(v[2]!) }
  const root = document.querySelector('dialog[open]') ?? document.body
  const name = (el: Element) => `${el.tagName}.${el.getAttribute('class') ?? ''}`
  const faults: string[] = []
  for (const el of [root, ...root.querySelectorAll('*')]) {
    if (!el.checkVisibility({ opacityProperty: true, visibilityProperty: true }) || el.closest('.sr, .skip')) continue
    const box = el.getBoundingClientRect(), back = rgb(getComputedStyle(el).backgroundColor)
    // Green, yellow and red may be bright. A surface that is bright without much colour is a leftover.
    if (box.width * box.height > 150 && back[3] > 60 && lum(back) > 0.25 && Math.max(...back.slice(0, 3)) - Math.min(...back.slice(0, 3)) < 90) faults.push(`pale surface ${name(el)} rgb(${back.slice(0, 3)})`)
  }
  const walk = document.createTreeWalker(root, NodeFilter.SHOW_TEXT)
  while (walk.nextNode()) {
    const el = walk.currentNode.parentElement!, text = walk.currentNode.textContent!.trim()
    if (!text || !el.checkVisibility({ opacityProperty: true, visibilityProperty: true }) || el.closest('.sr, .skip, script, style, noscript, .place, #toast')) continue
    let back: readonly number[] | null = null
    for (let n: Element | null = el; n && !back; n = n.parentElement) {
      // The chosen tab's green marker is drawn by its parent.
      if (n.matches('.tabs [aria-current]')) back = rgb(getComputedStyle(n.parentElement!, '::before').backgroundColor)
      else { const v = rgb(getComputedStyle(n).backgroundColor); if (v[3] > 230) back = v }
    }
    const style = getComputedStyle(el), a = lum(rgb(style.color)), b = lum(back ?? [16, 19, 15])
    const ratio = (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05), size = parseFloat(style.fontSize)
    if (ratio < (size >= 24 || (size >= 18.66 && Number(style.fontWeight) >= 700) ? 3 : 4.5)) faults.push(`${ratio.toFixed(2)} ${name(el)} "${text.slice(0, 30)}"`)
  }
  return [...new Set(faults)]
})

test('redesign: every screen and state is dark and readable, with nothing pale left over', async () => {
  const token = await newUser({ allergens: ['peanut'] })
  const page = await openPage(undefined, 1360, 860)
  const check = async (where: string) => { await page.waitForTimeout(300); assert.deepEqual(await colourFaults(page), [], where) }
  await check('sign in')
  await page.getByRole('button', { name: 'Create an account' }).click()
  await page.getByLabel('Your name').fill('Meera')
  await page.getByLabel('Email').fill('dark@example.com')
  await page.getByLabel('Password').fill('correct-horse-9')
  await page.getByRole('button', { name: 'Continue' }).click()
  await page.getByLabel('Peanut').check()
  await check('sign up, with a choice made')
  await page.evaluate((value) => localStorage.setItem('twiggy.session', value), token)
  await page.goto(`${base}#/explore`)
  await page.reload()
  await page.locator('.cards .card').first().waitFor()
  for (const [address, ready] of [['#/cart', '.empty'], ['#/orders', '.empty'], ['#/account', '.panel'], ['#/credits', 'h1'], ['#/developer', 'h1']] as const) {
    await page.goto(base + address)
    await page.locator(`main ${ready}`).first().waitFor()
    await check(`${address} with nothing in it`)
  }
  await fillCart(token, 2)
  script = orderByChat
  for (const width of [1360, 390]) {
    await page.setViewportSize({ width, height: 860 })
    for (const [address, ready] of [['#/explore', '.cards .card'], ['#/restaurant/R058', '.dish'], ['#/cart', '.line'], ['#/review', '.bill'], ['#/genie', '.starters']] as const) {
      await page.goto(`${base}#/credits`)
      await page.goto(base + address)
      await page.reload()
      await page.locator(`main ${ready}`).first().waitFor()
      await check(`${address} at ${width}`)
    }
  }
  await page.setViewportSize({ width: 1360, height: 860 })
  await page.goto(`${base}#/restaurant/R058`)
  await page.getByRole('button', { name: /^Choose / }).first().click()
  await check('choosing a dish')
  await page.keyboard.press('Escape')
  await page.locator('dialog').waitFor({ state: 'detached' })
  // Under the pointer and switched off, a button must still be readable.
  for (const [address, buttons] of [['#/restaurant/R058', '.chip, .dish-side .btn, .side .btn'], ['#/cart', '.btn, .stepper button, .link'], ['#/account', '.choice, .btn']] as const) {
    await page.goto(base + address)
    await page.locator(`main ${buttons}`).first().waitFor()
    for (const button of (await page.locator(`main :is(${buttons})`).all()).slice(0, 8)) {
      await button.hover()
      await page.waitForTimeout(170)
      assert.deepEqual(await colourFaults(page), [], `hover on ${address}`)
    }
    await page.evaluate(() => document.querySelectorAll('main button').forEach((b) => { (b as HTMLButtonElement).disabled = true }))
    await check(`${address} with its buttons off`)
  }
  await page.goto(`${base}#/genie`)
  await page.getByLabel('Message Genie').fill('order one biryani')
  await page.keyboard.press('Enter')
  await page.getByRole('button', { name: 'Yes, place it' }).waitFor()
  await check('a Genie reply with an order to confirm')
  await page.getByRole('button', { name: 'Yes, place it' }).click()
  await page.goto(`${base}#/orders`)
  await page.locator('.order-card').first().waitFor()
  await check('My Orders')
  await page.locator('.order-card').first().click()
  await page.getByRole('button', { name: 'Cancel order' }).click()
  await check('the cancel question')
  // Taking something away never looks like going ahead.
  const [away, keep] = await page.evaluate(() => ['.btn.danger', '.btn:not(.danger)'].map((s) => getComputedStyle(document.querySelector(`dialog ${s}`)!).backgroundColor))
  assert.notEqual(away, keep)
  await page.getByRole('button', { name: 'I ordered by mistake' }).click()
  await page.getByRole('heading', { name: /cancelled/i }).waitFor()
  await check('a cancelled order')
  await page.context().close()
})

test('redesign: movement uses only transform, opacity and colour, hover needs a mouse, and nothing runs at rest', async () => {
  const token = await newUser()
  await fillCart(token, 1)
  const page = await openPage(token)
  const found = await page.evaluate(() => {
    const cheap = new Set(['opacity', 'scale', 'translate', 'rotate', 'transform', 'color', 'background-color', 'border-color', 'visibility', 'overlay', 'display', 'none', 'stroke-dashoffset', 'animation-timing-function', 'animation-composition'])
    const faults: string[] = []
    const walk = (rules: CSSRuleList, gated: boolean) => {
      for (const rule of rules) {
        if (rule instanceof CSSKeyframesRule) for (const k of rule.cssRules) for (const p of (k as CSSKeyframeRule).style) if (!cheap.has(p)) faults.push(`@keyframes ${rule.name}: ${p}`)
        if (rule instanceof CSSStyleRule) {
          for (const p of rule.style.transitionProperty.split(',').map((x) => x.trim()).filter(Boolean)) if (!cheap.has(p)) faults.push(`${rule.selectorText}: transition ${p}`)
          if (!gated && /:hover/.test(rule.selectorText)) faults.push(`${rule.selectorText}: hover without a mouse`)
        }
        if ('cssRules' in rule && !(rule instanceof CSSKeyframesRule)) walk(rule.cssRules as CSSRuleList, gated || (rule instanceof CSSMediaRule && /hover: hover/.test(rule.conditionText)))
      }
    }
    for (const sheet of document.styleSheets) walk(sheet.cssRules, false)
    return faults
  })
  assert.deepEqual(found, [])
  for (const [address, ready] of [['#/explore', '.cards .card'], ['#/restaurant/R058', '.dish'], ['#/cart', '.line'], ['#/genie', '.starters'], ['#/orders', '.empty']] as const) {
    await page.goto(base + address)
    await page.locator(`main ${ready}`).first().waitFor()
    await page.waitForTimeout(700)
    assert.deepEqual(await page.evaluate(() => document.getAnimations().filter((a) => a.playState === 'running').map((a) => (a as CSSAnimation).animationName)), [], address)
  }
  await page.context().close()
})

test('redesign: a dialog can turn back halfway, quick presses never hide a number, and choices do not push each other', async () => {
  const token = await newUser()
  await fillCart(token, 1)
  for (const [width, height] of [[1360, 860], [390, 844]] as const) {
    const page = await openPage(token, width, height)
    await page.goto(`${base}#/restaurant/R058`)
    await page.locator('.dish').first().waitFor()
    await page.waitForTimeout(400)
    for (const part of [0.3, 0.7]) {
      const turn = await page.evaluate(async (at) => {
        const frame = () => new Promise(requestAnimationFrame)
        const opener = document.querySelector<HTMLElement>('.dish-side .btn')!
        opener.focus()
        opener.click()
        const dialog = document.querySelector('dialog')!
        // How open it is, from 0 to 1: by opacity in the middle of a screen, by place when it is a sheet.
        const open = () => innerWidth > 760 ? Number(getComputedStyle(dialog).opacity) : dialog.offsetHeight ? (innerHeight - dialog.getBoundingClientRect().top) / dialog.offsetHeight : 0
        const start = performance.now()
        while (performance.now() - start < at) await frame()
        const cut = open()
        dialog.close()
        const path = [] as number[]
        const free = getComputedStyle(dialog).pointerEvents === 'none'
        while (dialog.isConnected) { path.push(open()); await frame() }
        return { cut, path, free, focus: document.activeElement === opener }
      }, 200 * part)
      assert.ok(turn.cut > 0 && turn.path[0]! <= turn.cut + 0.02 && turn.path.every((v, i) => i === 0 || v <= turn.path[i - 1]! + 0.02), `closes from where it was at ${width}: ${JSON.stringify(turn)}`)
      assert.ok(turn.free && turn.focus, 'the page can be used at once and the keyboard is back')
    }
    // Opened and closed five times within a second.
    await page.evaluate(async () => { for (let i = 0; i < 5; i++) { document.querySelector<HTMLElement>('.dish-side .btn')!.click(); await new Promise((r) => setTimeout(r, 90)); document.querySelector<HTMLDialogElement>('dialog[open]')!.close(); await new Promise((r) => setTimeout(r, 90)) } })
    await page.waitForFunction(() => !document.querySelector('dialog'))
    await page.goto(`${base}#/cart`)
    await page.locator('.stepper').first().waitFor()
    await page.waitForTimeout(300)
    await page.evaluate(() => {
      const w = window as any
      w.lowest = 1
      const look = () => { for (const el of document.querySelectorAll('.stepper .num b, .line-total b, .bill-total b, .count')) if (el.checkVisibility()) w.lowest = Math.min(w.lowest, Number(getComputedStyle(el).opacity)); requestAnimationFrame(look) }
      look()
    })
    for (let i = 0; i < 4; i++) await page.getByRole('button', { name: /^One more/ }).first().click()
    await page.waitForTimeout(250)
    assert.equal(await page.evaluate(() => (window as any).lowest), 1)
    for (let i = 0; i < 4; i++) await page.getByRole('button', { name: /^One less/ }).first().click()
    await page.goto(`${base}#/account`)
    await page.locator('.choice').first().waitFor()
    const places = () => page.evaluate(() => [...document.querySelectorAll('.choice')].map((el) => { const b = el.getBoundingClientRect(); return [b.left, b.width] }))
    const before = await places()
    await page.getByLabel('Peanut').check()
    await page.waitForTimeout(200)
    assert.deepEqual(await places(), before)
    await page.context().close()
  }
})

test('redesign: on the narrowest phone the checkout steps stay on one line and the search hint is not cut', async () => {
  const token = await newUser()
  await fillCart(token, 1)
  const page = await openPage(token, 320, 640)
  const room = await page.evaluate(() => {
    const input = document.querySelector<HTMLInputElement>('.search input')!, style = getComputedStyle(input), c = document.createElement('canvas').getContext('2d')!
    c.font = `${style.fontWeight} ${style.fontSize} ${style.fontFamily}`
    return input.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight) - c.measureText(input.placeholder).width
  })
  assert.ok(room >= 0, `${room}px left`)
  await page.goto(`${base}#/cart`)
  await page.locator('.steps').waitFor()
  assert.deepEqual(await page.evaluate(() => [...document.querySelectorAll('.steps li')].map((li) => li.getBoundingClientRect().height < 34 && li.getBoundingClientRect().right <= innerWidth)), [true, true, true])
  await page.context().close()
})

test('redesign: only opening a menu on a computer copies the screen to carry its photo; tabs and phones never do', async () => {
  const token = await newUser()
  for (const [width, height, wanted] of [[1360, 860, 1], [390, 844, 0]] as const) {
    const page = await openPage(token, width, height)
    await page.evaluate(() => { const w = window as any, real = document.startViewTransition.bind(document); w.copies = 0; document.startViewTransition = ((change: any) => { w.copies++; return real(change) }) as any })
    for (const name of [/Orders/, /Genie/, /Explore/]) { await page.getByRole('navigation', { name: 'Main' }).getByRole('link', { name }).click(); await page.waitForTimeout(150) }
    assert.equal(await page.evaluate(() => (window as any).copies), 0, `tabs at ${width}`)
    await page.locator('a.card').first().click()
    await page.locator('.dish').first().waitFor()
    assert.equal(await page.evaluate(() => (window as any).copies), wanted, `a menu at ${width}`)
    await page.context().close()
  }
})

test('redesign: a slow answer about the old cart never undoes a press of + made after it was asked for', async () => {
  const token = await newUser()
  await fillCart(token, 1)
  const page = await openPage(token)
  let release = () => {}
  const held = new Promise<void>((resolve) => { release = resolve })
  let first = true
  await page.route('**/api/cart', async (route) => {
    if (!first) return route.continue()
    first = false
    // The server answers now, with the old quantity; the answer reaches the page late.
    const response = await route.fetch()
    await held
    await route.fulfill({ response })
  })
  await page.goto(`${base}#/cart`)
  const more = page.getByRole('button', { name: /^One more/ }).first()
  const shown = page.locator('.stepper .num').first()
  await more.click()
  await page.waitForFunction(() => document.querySelector('.stepper .num')?.textContent === '2')
  release()
  await page.waitForTimeout(400)
  assert.equal(await shown.innerText(), '2')
  await more.click()
  await page.waitForFunction(() => document.querySelector('.stepper .num')?.textContent === '3')
  assert.equal((await api('/api/cart', token)).items[0].quantity, 3)
  await page.context().close()
})

test('redesign: with reduced motion a dialog still fades but does not travel, and a changing order does not push the page', async () => {
  const token = await newUser()
  const page = await openPage(token, 390, 844)
  await page.emulateMedia({ reducedMotion: 'reduce' })
  await page.goto(`${base}#/restaurant/R058`)
  await page.locator('.dish').first().waitFor()
  const seen = await page.evaluate(async () => {
    document.querySelector<HTMLElement>('.dish-side .btn')!.click()
    const dialog = document.querySelector('dialog')!, tops = new Set<number>(), fades: number[] = []
    for (let i = 0; i < 90 && fades.at(-1) !== 1; i++) { tops.add(Math.round(dialog.getBoundingClientRect().top)); fades.push(Number(getComputedStyle(dialog).opacity)); await new Promise(requestAnimationFrame) }
    return { tops: [...tops], fades }
  })
  assert.equal(seen.tops.length, 1, `stays in place: ${seen.tops}`)
  assert.ok(seen.fades[0]! < 1 && seen.fades.at(-1) === 1, `fades in: ${seen.fades}`)
  await page.keyboard.press('Escape')
  await page.emulateMedia({ reducedMotion: 'no-preference' })
  await fillCart(token, 1)
  const preview = await api('/api/orders/preview', token, 'POST')
  await api(`/api/orders/confirmations/${preview.confirmationId}/approve`, token, 'POST', { kind: 'NORMAL', snapshotHash: preview.snapshotHash })
  const { order } = await api('/api/orders', token, 'POST', { confirmationId: preview.confirmationId })
  await page.goto(`${base}#/orders/${order.id}`)
  await page.locator('.timeline').waitFor()
  await page.waitForTimeout(500)
  await page.evaluate(() => { const w = window as any; w.shift = 0; new PerformanceObserver((list) => { for (const e of list.getEntries()) w.shift += (e as any).value }).observe({ type: 'layout-shift' }) })
  for (let step = 2; step <= 5; step++) {
    await simulateAdvanceOrder(connection.db, order.id)
    await page.waitForFunction((n) => document.querySelectorAll('.timeline time').length === n, step)
    await page.waitForTimeout(250)
  }
  assert.ok(await page.evaluate(() => (window as any).shift) < 0.05, `moved by ${await page.evaluate(() => (window as any).shift)}`)
  await page.context().close()
})

/** Records every movement started by a script on this page: what moved, and how. */
const watchMoves = (page: Page) => page.evaluate(() => {
  const w = window as any, real = Element.prototype.animate
  w.moves = []
  Element.prototype.animate = function (frames: any, options: any) { w.moves.push({ on: `${this.tagName}.${this.className}`, key: (this as HTMLElement).dataset.key, frames: JSON.stringify(frames), delay: options.delay ?? 0 }); return real.call(this, frames, options) }
})
const moves = (page: Page) => page.evaluate(() => (window as any).moves.splice(0)) as Promise<Array<{ on: string; key?: string; frames: string; delay: number }>>
const focused = (page: Page) => page.evaluate(() => { const el = document.activeElement!; return el === document.body ? 'nothing' : el.getAttribute('aria-label') ?? el.textContent!.trim() })

test('audit N1: a page without a tab marks no tab, and coming back does not slide the marker in from another one', async () => {
  for (const [bar, width] of [['#tabbar', 390], ['.tabs', 1360]] as const) {
    const page = await openPage(await newUser(), width, 844)
    const marker = () => page.evaluate((s) => { const m = getComputedStyle(document.querySelector(s)!, '::before'); return { seen: Number(m.opacity), x: parseFloat(m.translate) || 0 } }, bar)
    const press = (name: string) => page.evaluate(async ([s, label]) => {
      const el = document.querySelector(s!)!, places: number[] = []
      ;[...el.querySelectorAll('a')].find((a) => a.textContent!.includes(label!))!.click()
      for (let i = 0; i < 25; i++) { await new Promise(requestAnimationFrame); if (el.getAttribute('data-at') !== '-1') places.push(Math.round(parseFloat(getComputedStyle(el, '::before').translate) || 0)) }
      return [...new Set(places)]
    }, [bar, name])
    await page.goto(`${base}#/orders`)
    await page.waitForTimeout(350)
    await page.goto(`${base}#/account`)
    await page.locator('.settings').waitFor()
    await page.waitForTimeout(350)
    assert.equal((await marker()).seen, 0, `${bar} on Account`)
    assert.equal(await page.locator(`${bar} [aria-current]`).count(), 0)
    // The first drawn places still belong to Account; from the change on there is one place only.
    const back = (await press('Cart')).filter((x) => x !== 0)
    assert.equal(back.length, 1, `${bar} appears in place: ${back}`)
    await page.waitForTimeout(300)
    assert.equal((await marker()).seen, 1)
    assert.ok((await press('Genie')).length > 2, `${bar} slides between tabs`)
    await page.context().close()
  }
})

test('audit N2: a message says what kind it is by role, shape and colour, and is still there on the page it leads to', async () => {
  const token = await newUser()
  await fillCart(token, 1)
  const page = await openPage(token)
  const toast = page.locator('#toast.show')
  const look = () => page.evaluate(() => { const t = document.getElementById('toast')!, s = getComputedStyle(t, '::before'); return [t.getAttribute('role'), t.getAttribute('aria-live'), t.dataset['tone'], s.content, s.backgroundColor] })
  await page.goto(`${base}#/restaurant/${(await api('/api/cart', token)).restaurant.id}`)
  await page.getByRole('button', { name: /^Choose / }).first().click()
  await page.getByRole('button', { name: /^Add ·/ }).click()
  await toast.waitFor()
  const good = await look()
  assert.deepEqual(good.slice(0, 3), ['status', 'polite', 'success'])
  await page.goto(`${base}#/cart`)
  await page.route('**/api/cart/items/**', (route) => route.abort())
  await page.getByRole('button', { name: /^One more/ }).first().click()
  await toast.waitFor()
  const bad = await look()
  assert.deepEqual(bad.slice(0, 3), ['alert', 'assertive', 'error'])
  assert.notEqual(bad[3], good[3])
  assert.notEqual(bad[4], good[4])
  await page.waitForTimeout(4600)
  assert.equal(await toast.count(), 1, 'an error stays longer than four seconds')
  await page.evaluate(() => localStorage.setItem('twiggy.session', 'tg_expired'))
  await page.goto(`${base}#/orders`)
  await page.getByRole('heading', { name: 'Welcome back' }).waitFor()
  assert.equal(await toast.innerText(), 'Please sign in again.')
  await page.context().close()
})

test('audit W1: sign-up steps change only the form; the table stays still and the bars fill', async () => {
  const page = await openPage()
  await page.locator('.welcome-table .bowl').first().waitFor()
  await page.waitForTimeout(900)
  await page.evaluate(() => {
    const w = window as any
    w.table = document.querySelector('.welcome-table'); w.changes = 0; w.bowls = 0
    new MutationObserver((list) => { w.changes += list.length }).observe(w.table, { childList: true, subtree: true, attributes: true })
    w.table.addEventListener('transitionrun', () => { w.bowls++ })
  })
  await page.getByRole('button', { name: 'Create an account' }).click()
  assert.equal(await focused(page), 'Create your account')
  await page.evaluate(() => { (window as any).bars = document.querySelector('.progress') })
  await page.getByLabel('Your name').fill('Meera')
  await page.getByLabel('Email').fill('steps@example.com')
  await page.getByLabel('Password').fill('correct-horse-9')
  const way = () => page.evaluate(() => document.querySelector('.welcome-form form')!.getAnimations().map((a) => (a.effect as KeyframeEffect).getKeyframes()[0]!['translate'])[0])
  await page.getByRole('button', { name: 'Continue' }).click()
  assert.equal(await way(), '8px')
  await page.getByLabel('Vegetarian', { exact: true }).check()
  await page.getByRole('button', { name: 'Back' }).click()
  assert.equal(await way(), '-8px')
  assert.equal(await focused(page), 'Create your account')
  assert.equal(await page.getByLabel('Your name').inputValue(), 'Meera')
  await page.getByRole('button', { name: 'Continue' }).click()
  assert.equal(await page.locator('.progress .on').count(), 2)
  assert.deepEqual(await page.evaluate(() => { const w = window as any; return [w.table.isConnected, w.changes, w.bowls, w.bars === document.querySelector('.progress')] }), [true, 0, 0, true])
  await page.context().close()
})

test('audit E1: changing a filter keeps the list on the page until the new one is here, and the newest answer wins', async () => {
  const page = await openPage(await newUser())
  await page.waitForTimeout(500)
  await watchMoves(page)
  const gates: Array<() => void> = []
  await page.route(/\/api\/restaurants\?.*limit=12/, async (route) => { await new Promise<void>((resolve) => gates.push(resolve)); await route.continue() })
  const names = () => page.locator('.cards h3').allInnerTexts()
  const state = () => page.evaluate(() => ({ busy: document.querySelector('[data-results]')!.getAttribute('aria-busy'), waits: document.querySelectorAll('[data-results] .skeleton').length, height: document.querySelector('.cards')!.getBoundingClientRect().height }))
  const before = { names: await names(), ...(await state()) }
  await page.evaluate(() => { (window as any).first = document.querySelector('.cards > li') })
  await page.getByRole('button', { name: 'Rated 4.0+' }).click()
  await page.waitForTimeout(350)
  assert.deepEqual(await names(), before.names)
  assert.deepEqual(await state(), { busy: 'true', waits: 0, height: before.height })
  assert.ok(await page.evaluate(() => Number(getComputedStyle(document.querySelector('.cards')!).opacity)) < 0.6)
  assert.equal(await page.getByRole('button', { name: 'Rated 4.0+' }).getAttribute('aria-pressed'), 'true', 'the choice shows at once')
  // A second, newer question. Its answer comes first; the older one arrives afterwards and must not replace it.
  await page.getByLabel('Search a dish or restaurant').fill('dosa')
  await page.keyboard.press('Enter')
  await page.waitForTimeout(100)
  assert.equal(gates.length, 2)
  assert.equal(await page.getByRole('heading', { name: 'Results for “dosa”' }).count(), 0, 'the heading belongs to the list that is shown')
  gates[1]!()
  await page.getByRole('heading', { name: 'Results for “dosa”' }).waitFor()
  const newest = await names()
  gates[0]!()
  await page.waitForTimeout(300)
  assert.deepEqual(await names(), newest)
  assert.equal((await state()).busy, 'false')
  assert.match(await page.locator('[data-count]').innerText(), /^\d+ restaurants? found$/)
  // Restaurants that were in both lists did not move; there is no cascade.
  const kept = new Set(await page.evaluate(() => [...document.querySelectorAll<HTMLElement>('.cards > li')].map((li) => li.dataset['key'])))
  const moved = (await moves(page)).filter((m) => m.on.startsWith('LI') && kept.has(m.key))
  assert.ok(moved.every((m) => m.delay === 0))
  await page.unroute(/\/api\/restaurants\?.*limit=12/)
  await page.route(/\/api\/restaurants\?.*limit=12/, (route) => route.abort())
  await page.getByRole('button', { name: 'Open now' }).click()
  await page.locator('[data-results] .empty[role=alert]').waitFor()
  await page.unroute(/\/api\/restaurants\?.*limit=12/)
  await page.getByRole('button', { name: 'Try again' }).click()
  await page.locator('.cards .card').first().waitFor()
  await page.context().close()
})

test('audit R1: opening a menu does not make the page jump, and a filter leaves the dishes that stay alone', async () => {
  const token = await newUser()
  for (const [width, height] of [[1360, 860], [390, 844]] as const) {
    const page = await openPage(token, width, height)
    let release = () => {}
    const held = new Promise<void>((resolve) => { release = resolve })
    await page.route(/\/api\/restaurants\/R058/, async (route) => { await held; await route.continue() })
    await page.goto(`${base}#/restaurant/R058`)
    await page.locator('.cards .skeleton').first().waitFor()
    await watchMoves(page)
    const box = (s: string) => page.evaluate((q) => { const b = document.querySelector(q)!.getBoundingClientRect(); return [b.left, b.top + scrollY, b.width, b.height].map(Math.round) as [number, number, number, number] }, s)
    const waiting = await box('.cards .skeleton')
    release()
    await page.locator('.dish').first().waitFor()
    await page.waitForTimeout(500)
    const real = await box('.dish')
    for (const [i, most] of [[0, 1], [2, 1], [3, 24]] as const) assert.ok(Math.abs(waiting[i] - real[i]) <= most, `at ${width}: ${waiting} became ${real}`)
    assert.ok(Math.abs(waiting[1] - real[1]) <= 60, `top at ${width}: ${waiting} became ${real}`)
    const first = (await moves(page)).filter((m) => m.on.startsWith('LI'))
    assert.ok(first.length > 0 && Math.max(...first.map((m) => m.delay)) <= 150)
    await page.getByRole('button', { name: 'Mild to medium' }).click()
    const left = await page.locator('.dish').count()
    assert.deepEqual((await moves(page)).filter((m) => m.on.startsWith('LI')), [], 'nothing that stays moves')
    await page.getByRole('button', { name: 'Mild to medium' }).click()
    const all = await page.locator('.dish').count(), back = (await moves(page)).filter((m) => m.on.startsWith('LI'))
    assert.ok(all > left && back.length === Math.min(12, all - left) && back.every((m) => m.delay === 0), `${left} to ${all}, ${back.length} moved`)
    await page.context().close()
  }
})

test('audit R2: the dish dialog starts on the option to choose, is named, and its price follows the arrow keys', async () => {
  const page = await openPage(await newUser(), 390, 844)
  await page.goto(`${base}#/restaurant/R058`)
  await page.locator('.dish', { hasText: /options/ }).first().getByRole('button').click()
  const dialog = page.locator('dialog[open]')
  await dialog.waitFor()
  assert.equal(await page.evaluate(() => { const el = document.activeElement as HTMLInputElement; return el.name === 'option' && el.checked }), true)
  assert.ok((await dialog.getAttribute('aria-labelledby')) && await page.getByRole('dialog', { name: await dialog.locator('h2').innerText() }).count() === 1)
  assert.equal(await page.evaluate(() => document.getElementById(document.querySelector('.options')!.getAttribute('aria-describedby')!)!.hasAttribute('data-labels')), true)
  await page.waitForTimeout(400)
  assert.equal(await dialog.evaluate((el) => el.scrollTop), 0, 'the photo and name are still in view')
  await watchMoves(page)
  const add = dialog.getByRole('button', { name: /^Add ·/ }), before = await add.innerText()
  await page.keyboard.press('ArrowDown')
  assert.notEqual(await add.innerText(), before)
  assert.equal((await moves(page)).filter((m) => /roll/.test(m.on)).length, 1)
  await page.context().close()
})

test('audit C1 and C3: only a number that changed moves, in the direction it went, whoever changed it, and never fades', async () => {
  const token = await newUser()
  await fillCart(token, 3)
  const page = await openPage(token)
  await watchMoves(page)
  await page.goto(`${base}#/cart`)
  await page.locator('.line').first().waitFor()
  await page.waitForTimeout(400)
  const rolls = async () => (await moves(page)).filter((m) => /roll/.test(m.on))
  assert.deepEqual(await rolls(), [], 'nothing moves when the cart opens')
  assert.deepEqual(await page.evaluate(() => [...document.querySelectorAll('.roll')].flatMap((el) => el.getAnimations().length)).then((n) => n.filter(Boolean)), [])
  await page.getByRole('button', { name: /^One more/ }).first().click()
  await page.locator('.stepper', { hasText: '4' }).waitFor()
  const up = await rolls()
  assert.ok(up.some((m) => m.key === '4' && /0 35%/.test(m.frames)) && up.filter((m) => /0 3px/.test(m.frames)).length >= 3, JSON.stringify(up))
  // Someone else takes two away.
  const { items: [item] } = await api('/api/cart', token)
  await api(`/api/cart/items/${item.dishId}`, token, 'PATCH', { quantity: 2 }).catch(() => {})
  await page.locator('.stepper', { hasText: '2' }).waitFor()
  const down = await rolls()
  assert.ok(down.some((m) => m.key === '2' && /0 -35%/.test(m.frames)) && down.some((m) => /0 -3px/.test(m.frames)), JSON.stringify(down))
  assert.ok([...up, ...down].every((m) => !/opacity/.test(m.frames)))
  await page.context().close()
})

test('audit C2: a dish that leaves the cart fades out of reach, and the keyboard goes to the next one, then to the heading', async () => {
  const token = await newUser()
  const { items, restaurant } = await api('/api/restaurants/R058/menu', token)
  for (const dish of items.slice(0, 3)) await api('/api/cart/items', token, 'POST', { restaurantId: restaurant.id, dishId: dish.id, quantity: 1 })
  for (const calm of [false, true]) {
    if (calm) for (const dish of items.slice(0, 3)) await api('/api/cart/items', token, 'POST', { restaurantId: restaurant.id, dishId: dish.id, quantity: 1 })
    const page = await openPage(token)
    await page.emulateMedia({ reducedMotion: calm ? 'reduce' : 'no-preference' })
    await page.goto(`${base}#/cart`)
    await page.locator('.line').nth(2).waitFor()
    await page.waitForTimeout(300)
    await watchMoves(page)
    const rows = page.locator('.line[data-key]'), removes = page.locator('.line[data-key]').getByRole('button', { name: /^Remove / })
    const labels = await removes.evaluateAll((all) => all.map((el) => el.getAttribute('aria-label')))
    await removes.nth(1).focus()
    await page.keyboard.press('Enter')
    // The keyboard and a double press are safe at once, while the row is still fading.
    await page.waitForFunction(() => document.querySelectorAll('.line[data-key]').length === 2)
    const ghost = await page.evaluate(() => { const g = document.querySelector<HTMLElement>('.line:not([data-key])'); return g && [g.inert, g.getAttribute('aria-hidden')] })
    assert.ok(calm ? ghost === null : ghost === null || (ghost[0] && ghost[1] === 'true'))
    await page.waitForFunction((label) => document.activeElement?.getAttribute('aria-label') === label, labels[2])
    const moved = await moves(page)
    assert.equal(moved.some((m) => /LI.line/.test(m.on) && /translate/.test(m.frames)), !calm, JSON.stringify(moved))
    assert.ok(moved.every((m) => !/height|margin|top/.test(m.frames)))
    await page.waitForFunction(() => document.querySelectorAll('.line').length === 2)
    // Down to nothing with the minus button: the last one left, then the empty page.
    await page.getByRole('button', { name: /^One less/ }).nth(1).press('Enter')
    await page.waitForFunction((label) => document.activeElement?.getAttribute('aria-label') === label, labels[0])
    await page.keyboard.press('Enter')
    await page.locator('.empty').waitFor()
    assert.equal(await rows.count(), 0)
    // The live stream reports the same change a moment later; that must not take the keyboard away again.
    await page.waitForTimeout(300)
    assert.equal(await focused(page), 'Nothing here yet')
    assert.equal((await api('/api/cart', token)).items.length, 0)
    await page.context().close()
  }
})

test('audit K1: the price countdown warns in its last minute, and its end is announced and leads somewhere', async () => {
  const token = await newUser()
  await fillCart(token, 1)
  const page = await openPage(token)
  let left = 600
  await page.route(/\/api\/orders\/(preview|confirmations\/[^/]+)$/, async (route) => {
    const response = await route.fetch(), body = await response.json()
    await route.fulfill({ response, json: { ...body, expiresAt: new Date(Date.now() + left * 1000).toISOString() } })
  })
  await page.goto(`${base}#/review`)
  await page.getByRole('timer').waitFor()
  await page.waitForTimeout(1200)
  assert.equal(await page.locator('.last-call').count(), 0)
  assert.equal(await page.locator('[data-hold-news]').innerText(), '')
  left = 5
  await page.reload()
  await page.locator('.last-call').waitFor()
  await page.waitForFunction(() => /one more minute/.test(document.querySelector('[data-hold-news]')?.textContent ?? ''))
  await page.getByRole('heading', { name: 'This needs a fresh look' }).waitFor()
  assert.equal(await focused(page), 'This needs a fresh look')
  assert.match(await page.evaluate(() => document.getElementById(document.activeElement!.getAttribute('aria-describedby')!)!.textContent!), /expired/)
  assert.equal((await api('/api/orders', token)).orders.length, 0)
  await page.context().close()
})

test('audit O1 and O2: bowls are served one after another, and an order that ends moves to Earlier by itself', async () => {
  const token = await newUser()
  const place = async () => {
    await fillCart(token, 1)
    const preview = await api('/api/orders/preview', token, 'POST')
    await api(`/api/orders/confirmations/${preview.confirmationId}/approve`, token, 'POST', { kind: 'NORMAL', snapshotHash: preview.snapshotHash })
    return (await api('/api/orders', token, 'POST', { confirmationId: preview.confirmationId })).order.id as string
  }
  const [first, second, third] = [await place(), await place(), await place()]
  for (let i = 0; i < 4; i++) await simulateAdvanceOrder(connection.db, first)
  for (let i = 0; i < 3; i++) await simulateAdvanceOrder(connection.db, second)
  const page = await openPage(token)
  await page.goto(`${base}#/orders/${third}`)
  await page.locator('.timeline').waitFor()
  await page.waitForTimeout(300)
  const runs = page.evaluate(() => new Promise<Array<[string, number]>>((resolve) => {
    const seen: Array<[string, number]> = []
    document.querySelector('.track-hero')!.addEventListener('transitionrun', (event) => { const e = event as TransitionEvent, img = e.target as Element; if (e.propertyName === 'translate') { if (!seen.length) setTimeout(() => resolve(seen), 300); seen.push([img.parentElement!.className, parseFloat(getComputedStyle(img).transitionDelay)]) } })
  }))
  await simulateAdvanceOrder(connection.db, third)
  const served = await runs
  assert.equal(served.length, 2, JSON.stringify(served))
  assert.equal(new Set(served.map(([, delay]) => delay)).size, 2, 'not both at once')
  await page.goto(`${base}#/orders`)
  await page.locator('.rows li').nth(2).waitFor()
  await page.waitForTimeout(400)
  await watchMoves(page)
  await simulateAdvanceOrder(connection.db, second)
  await page.waitForFunction(() => document.querySelectorAll('.order-card').length === 1)
  assert.deepEqual((await moves(page)).filter((m) => m.on.startsWith('LI')).map((m) => m.key), [second])
  // The last one leaves "On the go": the rows under Earlier stay where they are.
  for (let i = 0; i < 3; i++) await simulateAdvanceOrder(connection.db, third)
  await page.waitForFunction(() => document.querySelectorAll('.order-card').length === 0)
  assert.deepEqual((await moves(page)).filter((m) => m.on.startsWith('LI')).map((m) => m.key), [third])
  await page.context().close()
})

test('audit G1: a reply being written shows that it goes on, and only its own turn is drawn', async () => {
  const page = await openPage(await newUser(), 390, 844)
  await page.goto(`${base}#/genie`)
  const say = async (text: string) => { await page.getByLabel('Message Genie').fill(text); await page.keyboard.press('Enter') }
  script = () => ({ text: 'First **answer**.' })
  await say('one')
  await page.getByText('answer', { exact: true }).waitFor()
  await page.waitForFunction(() => !document.querySelector('[data-send][data-busy]'))
  assert.equal(await page.locator('.caret').count(), 0)
  // Every piece of markup made while the second reply arrives, to see how much of the chat it covers.
  await page.evaluate(() => {
    const w = window as any, real = Object.getOwnPropertyDescriptor(Element.prototype, 'innerHTML')!
    w.made = []
    Object.defineProperty(HTMLTemplateElement.prototype, 'innerHTML', { ...real, set(value) { w.made.push(value); real.set!.call(this, value) } })
  })
  // The server checks a reply before it sends any of it, so a pause halfway has to be made here.
  await page.evaluate(() => {
    const w = window as any, real = window.fetch
    window.fetch = (async (input: any, options: any) => {
      if (options?.method !== 'POST' || !String(input).includes('/genie')) return real(input, options)
      return new Response(new ReadableStream({ start(c) { w.push = (event: any) => c.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(event)}\n\n`)); w.end = () => c.close() } }), { headers: { 'content-type': 'text/event-stream' } })
    }) as any
  })
  const push = (event: unknown) => page.evaluate((e) => (window as any).push(e), event)
  await say('two')
  await page.waitForFunction(() => (window as any).push)
  for (const text of ['Half ', 'of a ', '**bold']) { await push({ type: 'delta', text }); await page.waitForTimeout(60) }
  await page.getByText('Half of a').waitFor()
  assert.equal(await page.locator('.caret').count(), 1)
  assert.equal(await page.locator('.turn').last().locator('.caret').count(), 1)
  assert.equal(await page.locator('.dots').count(), 0)
  await page.waitForFunction(() => getComputedStyle(document.querySelector('.caret')!).opacity === '1')
  const made: string[] = await page.evaluate(() => (window as any).made.filter((m: string) => m.includes('Half')))
  assert.ok(made.length > 0 && made.every((m) => !m.includes('First')), 'the finished turn is not drawn again for each word')
  await push({ type: 'done', reply: 'A whole **reply**.', toolCalls: [], preview: null, cart: null })
  await page.evaluate(() => (window as any).end())
  await page.getByText('reply', { exact: true }).waitFor()
  await page.waitForFunction(() => !document.querySelector('.caret') && !document.querySelector('[data-send][data-busy]'))
  assert.equal(await page.locator('.turn').last().locator('.reply p').innerText(), 'A whole reply.')
  await page.context().close()
})

test('audit G2: on a phone the list of earlier chats stays open when a reply ends, and closes on Escape or a press outside', async () => {
  const page = await openPage(await newUser(), 390, 844)
  await page.goto(`${base}#/genie`)
  const say = async (text: string) => { await page.getByLabel('Message Genie').fill(text); await page.keyboard.press('Enter') }
  script = () => ({ text: 'Noted.' })
  await say('the first chat')
  const list = page.locator('.earlier ul'), button = page.locator('.earlier summary')
  await button.waitFor()
  assert.equal(await list.isVisible(), false)
  let finish = () => {}
  const held = new Promise<void>((resolve) => { finish = resolve })
  script = async () => { await held; return { text: 'And this too.' } }
  await say('a second message')
  await button.click()
  await list.waitFor()
  const refreshed = page.waitForResponse((r) => r.url().endsWith('/api/genie/conversations'))
  finish()
  await refreshed
  await page.waitForTimeout(200)
  assert.equal(await list.isVisible(), true, 'still open after the reply')
  await page.keyboard.press('Escape')
  assert.equal(await list.isVisible(), false)
  assert.equal(await focused(page), 'Earlier')
  await button.click()
  await page.locator('.log').click({ position: { x: 20, y: 300 } })
  assert.equal(await list.isVisible(), false)
  await page.getByRole('button', { name: 'New chat' }).click()
  await page.locator('.intro').waitFor()
  await page.context().close()
})

test('audit A1: saving the account keeps the keyboard on the button, says Saved there, and keeps what is still being typed', async () => {
  const token = await newUser()
  const page = await openPage(token)
  await page.context().grantPermissions(['geolocation'])
  await page.context().setGeolocation({ latitude: 17.4, longitude: 78.47 })
  await page.goto(`${base}#/account`)
  const address = page.getByLabel('Delivery address'), save = page.locator('[data-save]')
  await address.fill('Flat 9, Lake View')
  await page.evaluate(() => { (window as any).form = document.querySelector('form') })
  await page.getByRole('button', { name: 'Use my location' }).press('Enter')
  await page.getByRole('button', { name: 'Stop using my location' }).waitFor()
  assert.equal(await address.inputValue(), 'Flat 9, Lake View', 'typed but not saved yet')
  assert.equal(await focused(page), 'Stop using my location')
  await save.press('Enter')
  await page.getByRole('button', { name: 'Saved' }).waitFor()
  assert.equal(await page.evaluate(() => document.activeElement?.hasAttribute('data-save')), true)
  assert.equal(await page.locator('[data-news]').innerText(), 'Your changes are saved')
  assert.equal(await page.locator('#toast.show').count(), 0, 'said once, in one place')
  assert.equal((await api('/api/me', token)).profile.deliveryAddress, 'Flat 9, Lake View')
  await page.getByRole('button', { name: 'Save changes' }).waitFor()
  assert.equal(await page.evaluate(() => (window as any).form.isConnected && document.activeElement?.hasAttribute('data-save')), true)
  await page.route('**/api/me', (route) => (route.request().method() === 'GET' ? route.continue() : route.abort()))
  await save.click()
  await page.waitForFunction(() => document.querySelector('.form-error')?.textContent)
  assert.equal(await page.getByRole('button', { name: 'Saved' }).count(), 0)
  await page.context().close()
})

test('audit M1 and reduced motion: a finger gets an answer, and with less motion nothing new travels', async () => {
  const token = await newUser()
  await fillCart(token, 2)
  const context = await browser.newContext({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true })
  await context.addInitScript('globalThis.__name = (value) => value')
  const page = await context.newPage()
  page.setDefaultTimeout(10_000)
  await page.goto(base)
  await page.evaluate((value) => localStorage.setItem('twiggy.session', value), token)
  await page.reload()
  await page.locator('a.card').first().waitFor()
  const client = await context.newCDPSession(page)
  await client.send('DOM.enable'); await client.send('CSS.enable')
  const { root } = await client.send('DOM.getDocument')
  const pressed = async (selector: string) => {
    const { nodeId } = await client.send('DOM.querySelector', { nodeId: root.nodeId, selector })
    await client.send('CSS.forcePseudoState', { nodeId, forcedPseudoClasses: ['active'] })
    await page.waitForTimeout(250)
    const style = await page.evaluate((s) => { const c = getComputedStyle(document.querySelector(s)!); return [c.scale, c.opacity] }, selector)
    await client.send('CSS.forcePseudoState', { nodeId, forcedPseudoClasses: [] })
    return style
  }
  assert.equal((await pressed('a.card'))[0], '0.992')
  assert.equal((await pressed('.tabbar a'))[1], '0.7')
  await page.emulateMedia({ reducedMotion: 'reduce' })
  assert.equal((await pressed('a.card'))[0], 'none')
  await watchMoves(page)
  await page.getByRole('button', { name: 'Open now' }).click()
  await page.waitForFunction(() => document.querySelector('[data-results]')?.getAttribute('aria-busy') === 'false')
  await page.goto(`${base}#/restaurant/R058`)
  await page.locator('.dish').first().waitFor()
  await page.goto(`${base}#/cart`)
  await page.getByRole('button', { name: /^One more/ }).first().click()
  await page.locator('.stepper', { hasText: '3' }).waitFor()
  assert.deepEqual(await moves(page), [])
  await context.close()
})

test('cart: a press made while the one before it is still being sent is never lost', async () => {
  const token = await newUser()
  await fillCart(token, 1)
  const page = await openPage(token)
  await page.addInitScript(() => {
    const w = window as any, real = window.fetch
    window.fetch = (async (input: any, options: any) => String(input).includes('/api/events')
      ? new Response(new ReadableStream({ start(c) { w.push = (event: any) => c.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(event)}\n\n`)) } }), { headers: { 'content-type': 'text/event-stream' } })
      : real(input, options)) as any
  })
  await page.goto(`${base}#/cart`)
  await page.reload()
  const more = page.getByRole('button', { name: /^One more/ }).first(), shows = (n: number) => page.waitForFunction((x) => document.querySelector('.stepper .num')?.textContent === String(x), n)
  await more.click()
  await shows(2)
  const confirmed = await api('/api/cart', token)
  // The next press is held on its way while the live stream repeats the one before it, which wakes the buttons.
  let release = () => {}
  const held = new Promise<void>((resolve) => { release = resolve })
  await page.route('**/api/cart/items/*', async (route) => { await held; await route.continue() })
  await more.click()
  await page.evaluate((cart) => (window as any).push({ type: 'cart', cart, group: null }), confirmed)
  await more.click()
  release()
  await shows(4)
  assert.equal((await api('/api/cart', token)).items[0].quantity, 4)
  await page.context().close()
})

test('account: an allergy Genie just saved is ticked even if the page opened first, and Save keeps it', async () => {
  const token = await newUser()
  const page = await openPage(token)
  await page.goto(`${base}#/genie`)
  const say = async (text: string) => { await page.getByLabel('Message Genie').fill(text); await page.getByRole('button', { name: 'Send' }).click() }
  await say("I'm allergic to peanuts")
  await page.getByText('Do you want me to save this allergy to your profile too?').first().waitFor()
  let release = () => {}
  const held = new Promise<void>((resolve) => { release = resolve })
  await page.route('**/api/me', async (route) => { if (route.request().method() === 'GET') await held; await route.continue() })
  await say('yes')
  await page.getByText('Your profile now says to avoid peanut').first().waitFor()
  await page.goto(`${base}#/account`)
  await page.getByLabel('Name').fill('Typed Name')
  assert.equal(await page.getByLabel('Peanut').isChecked(), false)
  release()
  await page.waitForFunction(() => document.querySelector<HTMLInputElement>('input[value=peanut]')?.checked)
  assert.equal(await page.getByLabel('Name').inputValue(), 'Typed Name', 'what was typed stays')
  await page.getByRole('button', { name: 'Save changes' }).click()
  await page.getByRole('button', { name: 'Saved' }).waitFor()
  const { profile } = await api('/api/me', token)
  assert.deepEqual([profile.allergens, profile.name], [['peanut'], 'Typed Name'])
  await page.context().close()
})

test('audit: an older cart that arrives late on the live stream never undoes a press, and a newer one still shows', async () => {
  const token = await newUser()
  await fillCart(token, 1)
  const page = await openPage(token)
  await page.addInitScript(() => {
    const w = window as any, real = window.fetch
    window.fetch = (async (input: any, options: any) => String(input).includes('/api/events')
      ? new Response(new ReadableStream({ start(c) { w.push = (event: any) => c.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(event)}\n\n`)) } }), { headers: { 'content-type': 'text/event-stream' } })
      : real(input, options)) as any
  })
  await page.goto(`${base}#/cart`)
  await page.reload()
  const more = page.getByRole('button', { name: /^One more/ }).first(), shows = (n: number) => page.waitForFunction((x) => document.querySelector('.stepper .num')?.textContent === String(x), n)
  const push = (cart: unknown) => page.evaluate((c) => (window as any).push({ type: 'cart', cart: c, group: null }), cart)
  await more.click()
  await shows(2)
  const older = await api('/api/cart', token)
  await more.click()
  await shows(3)
  await push(older)
  await page.waitForTimeout(150)
  assert.equal(await page.locator('.stepper .num').first().innerText(), '3')
  await more.click()
  await shows(4)
  assert.equal((await api('/api/cart', token)).items[0].quantity, 4, 'no press is lost')
  // A friend's change is newer, so it shows.
  await api(`/api/cart/items/${older.items[0].dishId}`, token, 'PATCH', { quantity: 2 })
  await push(await api('/api/cart', token))
  await shows(2)
  await page.context().close()
})

test('screens: the opening plays once per tab, moves the logo into the header, and never stands in the way', async () => {
  const context = await browser.newContext({ viewport: { width: 1360, height: 860 } })
  const watch = async () => {
    const page = await context.newPage()
    page.setDefaultTimeout(10_000)
    page.on('pageerror', (error) => problems.push(`page error: ${error.message}`))
    page.on('console', (message) => { if (message.type() === 'error') problems.push(message.text()) })
    return page
  }
  const page = await watch()
  await page.goto(base)
  await page.locator('.opening svg').waitFor()
  assert.equal(await page.locator('.opening').getAttribute('aria-hidden'), 'true')
  await page.locator('.opening').waitFor({ state: 'detached' })
  await page.locator('#header .wordmark').waitFor()
  await page.getByRole('link', { name: 'Twiggy Genie' }).waitFor()
  await page.reload()
  await page.getByRole('heading', { name: 'Welcome back' }).waitFor()
  assert.equal(await page.locator('.opening').isVisible(), false, 'not again in the same tab')
  // A key ends it at once, and still does what it does.
  const second = await watch()
  await second.goto(base, { waitUntil: 'domcontentloaded' })
  await second.locator('.opening svg').waitFor()
  const from = Date.now()
  await second.keyboard.press('Tab')
  await second.locator('.opening').waitFor({ state: 'detached' })
  assert.ok(Date.now() - from < 1200, 'a key press ends it')
  // A link to one thing goes straight to it.
  const third = await watch()
  await third.goto(`${base}#/credits`)
  await third.locator('#header .wordmark').waitFor()
  assert.equal(await third.locator('.opening').isVisible(), false)
  await context.close()
  const calm = await browser.newContext({ reducedMotion: 'reduce' })
  const still = await calm.newPage()
  await still.goto(base)
  await still.locator('.opening svg').waitFor()
  assert.equal(await still.evaluate(() => document.querySelector('.opening')!.getAnimations({ subtree: true }).length), 0, 'nothing moves when less motion is asked for')
  await still.locator('.opening').waitFor({ state: 'detached' })
  await calm.close()
})

test('Genie: while it works the chat shows the step it is on and what the finished ones found', async () => {
  const token = await newUser()
  const gates = [0, 1, 2].map(() => { let open = () => {}; const wait = new Promise<void>((resolve) => { open = resolve }); return { wait, open } })
  script = async ({ outputs }) => {
    await gates[outputs.length]?.wait
    return outputs.length === 0 ? { tools: [{ name: 'search_restaurants', args: { city: 'Hyderabad', dishQuery: 'biryani', openNow: true } }] }
      : outputs.length === 1 ? { tools: [{ name: 'add_to_cart', args: { dishId: outputs[0].restaurants[0].matchingDishes[0].id } }] }
      : { text: 'Your biryani is in the cart.' }
  }
  const page = await openPage(token)
  await page.goto(`${base}#/genie`)
  await page.getByLabel('Message Genie').fill('add one biryani')
  await page.keyboard.press('Enter')
  await page.locator('.doing', { hasText: 'Thinking…' }).waitFor()
  assert.equal(await page.locator('.did li').count(), 0, 'no step is shown before there is one')
  gates[0]!.open()
  await page.locator('.doing', { hasText: 'Collecting the dishes that fit you…' }).waitFor()
  assert.match(await page.locator('.did').innerText(), /Looked through restaurants\s+Biryani, open now, in Hyderabad · \d+ places?/)
  await page.locator('.doing', { hasText: /\d+s/ }).waitFor()
  gates[1]!.open()
  await page.locator('.doing', { hasText: 'Checking your cart and total…' }).waitFor()
  assert.equal(await page.locator('.did li').count(), 2)
  assert.doesNotMatch(await page.locator('.reply').innerText(), /search_restaurants|add_to_cart|dishId/)
  assert.equal(await page.locator('.turn-card').count(), 0, 'the cart card waits for the reply')
  gates[2]!.open()
  await page.getByText('Your biryani is in the cart.').first().waitFor()
  await page.locator('.turn-card').waitFor()
  assert.equal(await page.locator('.at-work').count(), 0)
  await page.getByText('How Genie got here: 2 steps').waitFor()
  await page.context().close()
})

/** Watches for thrown leaves, which clear themselves away before a test could look for them. */
const watchLeaves = (page: Page) => page.evaluate(() => {
  const w = window as any
  w.leaves = []
  new MutationObserver((changes) => changes.forEach((c) => c.addedNodes.forEach((n) => {
    if (n instanceof HTMLElement && n.classList.contains('splash')) w.leaves.push({ bits: n.querySelectorAll('.bit').length, placed: Boolean(document.querySelector('.ordered')) || location.hash.includes('/orders/') })
  }))).observe(document.body, { childList: true })
})

test('screens: leaves fly when the server has placed the order, and never when it has not', async () => {
  const token = await newUser()
  await fillCart(token, 1)
  const page = await openPage(token)
  await page.goto(`${base}#/review`)
  await page.locator('[data-action=confirm]').waitFor()
  await watchLeaves(page)
  // Refused: the button must not claim anything.
  await page.route('**/api/orders', (route) => (route.request().method() === 'POST' ? route.fulfill({ status: 503, contentType: 'application/json', body: '{"error":{"code":"UNAVAILABLE","message":"Please try again."}}' }) : route.fallback()))
  await page.route('**/api/orders/**', (route) => (route.request().method() === 'POST' ? route.fulfill({ status: 503, contentType: 'application/json', body: '{"error":{"code":"UNAVAILABLE","message":"Please try again."}}' }) : route.fallback()))
  await page.locator('[data-action=confirm]').click()
  await page.waitForTimeout(900)
  assert.deepEqual(await page.evaluate(() => (window as any).leaves), [])
  assert.equal(await page.locator('.ordered').count(), 0)
  assert.equal((await api('/api/orders', token)).orders.length, 0)
  await page.unrouteAll()
  problems.splice(0, problems.length, ...problems.filter((p) => !/503/.test(p)))
  await page.goto(`${base}#/cart`)
  await page.goto(`${base}#/review`)
  await page.locator('[data-action=confirm]').click()
  await page.locator('.timeline').waitFor()
  const leaves = await page.evaluate(() => (window as any).leaves)
  assert.equal(leaves.length, 1, 'one splash for one order')
  assert.ok(leaves[0].placed && leaves[0].bits > 20)
  assert.equal((await api('/api/orders', token)).orders.length, 1)
  await page.waitForFunction(() => !document.querySelector('.splash'))
  await page.context().close()
})

test('screens: with less motion asked for, no leaves fly and scrolling moves nothing', async () => {
  const token = await newUser()
  await fillCart(token, 1)
  const page = await openPage(token)
  await page.emulateMedia({ reducedMotion: 'reduce' })
  await page.goto(`${base}#/explore`)
  await page.locator('.cards .card').first().waitFor()
  await watchMoves(page)
  await page.mouse.wheel(0, 1500)
  await page.waitForTimeout(400)
  assert.deepEqual((await moves(page)).map((m) => m.on), [])
  assert.equal(await page.evaluate(() => (document.querySelector('.hero .thali') as HTMLElement).style.rotate), '')
  await watchLeaves(page)
  await page.goto(`${base}#/review`)
  await page.locator('[data-action=confirm]').click()
  await page.locator('.timeline').waitFor()
  assert.deepEqual(await page.evaluate(() => (window as any).leaves), [])
  await page.context().close()
})

test('screens: parts of a page arrive as you scroll to them, fully visible throughout, and then keep still', async () => {
  const page = await openPage(await newUser())
  await page.goto(`${base}#/explore`)
  await page.locator('.cards .card').first().waitFor()
  await page.waitForTimeout(700)
  await watchMoves(page)
  for (let i = 0; i < 8; i++) { await page.mouse.wheel(0, 500); await page.waitForTimeout(90) }
  const seen = await moves(page)
  assert.ok(seen.some((m) => m.on.startsWith('LI.')) && seen.some((m) => /quote|foot|wish/.test(m.on)), JSON.stringify(seen.map((m) => m.on)))
  assert.equal(await page.evaluate(() => [...document.querySelectorAll('.cards > li')].every((el) => getComputedStyle(el).opacity === '1')), true)
  await page.waitForTimeout(1300)
  assert.equal(await page.evaluate(() => document.getAnimations().filter((a) => a.playState === 'running').length), 0)
  await page.mouse.wheel(0, -5000)
  await page.waitForTimeout(200)
  await moves(page)
  await page.mouse.wheel(0, 2500)
  await page.waitForTimeout(300)
  assert.deepEqual((await moves(page)).filter((m) => m.on.startsWith('LI.')), [], 'nothing arrives twice')
  await page.context().close()
})

test('screens: every page but the chat ends with the name and a quote that names its book', async () => {
  const token = await newUser()
  const page = await openPage(token)
  for (const address of ['#/explore', '#/restaurant/R058', '#/cart', '#/orders', '#/account', '#/credits', '#/developer']) {
    await page.goto(base + address)
    await page.locator('main h1').first().waitFor({ state: 'attached' })
    assert.equal(await page.locator('#foot .wordmark').isVisible(), true, address)
    assert.match(await page.locator('#foot figcaption').innerText(), /^(George Bernard Shaw, Man and Superman|Virginia Woolf, A Room of One’s Own|Jean Anthelme Brillat-Savarin, The Physiology of Taste)$/)
  }
  await page.goto(`${base}#/genie`)
  await page.locator('.starters').waitFor()
  assert.equal(await page.locator('#foot').isVisible(), false)
  await page.context().close()
})

test('Genie: a dish card turns over to what the menu records, by mouse and by keyboard, and only its open side can be reached', async () => {
  const token = await newUser()
  const page = await openPage(token)
  let dish: any
  script = ({ outputs }) => {
    if (outputs.length === 0) return { tools: [{ name: 'get_menu', args: { restaurantId: 'R058' } }] }
    dish = outputs[0].items.find((d: any) => d.allergens?.length) ?? outputs[0].items[0]
    return { text: `**${dish.name}** at ${outputs[0].restaurant.name}: ₹${Number(dish.price)}, about ${dish.etaMinutes} min` }
  }
  await page.goto(`${base}#/genie`)
  await page.getByLabel('Message Genie').fill('What do they have?')
  await page.keyboard.press('Enter')
  const card = page.locator('.suggestion')
  await card.waitFor()
  await page.waitForTimeout(700)
  assert.equal(await card.count(), 1, 'one card for the one dish that was returned')
  assert.match(await card.locator('.front').innerText(), new RegExp(`₹${Number(dish.price)}`))
  assert.deepEqual(await card.locator('.face').evaluateAll((list) => list.map((el) => (el as HTMLElement).inert)), [false, true])
  await page.getByRole('button', { name: `About ${dish.name}` }).click()
  await page.waitForTimeout(600)
  assert.deepEqual(await card.locator('.face').evaluateAll((list) => list.map((el) => (el as HTMLElement).inert)), [true, false])
  assert.match(await card.locator('.behind').innerText(), dish.allergens?.length ? /Contains / : /No listed allergens/)
  assert.equal(await focused(page), `Back to ${dish.name}`)
  await page.keyboard.press('Enter')
  assert.equal(await focused(page), `About ${dish.name}`)
  await page.getByRole('button', { name: /^Add / }).click()
  await card.locator('.stepper').waitFor()
  assert.equal((await api('/api/cart', token)).items[0].dishId, dish.id)
  await page.context().close()
})

test('screens: an allergy saved elsewhere is shown on the account page, and saving something else never removes it', async () => {
  const token = await newUser({ allergens: ['soy'] })
  const page = await openPage(token)
  await page.goto(`${base}#/genie`)
  await page.locator('.starters').waitFor()
  // What leaving the chat before its last message looks like: the server has saved the allergy and this page was not told.
  await api('/api/me', token, 'PATCH', { allergens: ['soy', 'peanut'] })
  await page.goto(`${base}#/account`)
  assert.equal(await page.getByLabel('Peanut').isChecked(), true)
  assert.equal(await page.getByLabel('Soy').isChecked(), true)
  // Saved in another tab while this form is already open.
  await api('/api/me', token, 'PATCH', { allergens: ['soy', 'peanut', 'egg'] })
  await page.getByLabel('Name').fill('Asha R')
  await page.getByRole('button', { name: 'Save changes' }).click()
  await page.getByText('Saved', { exact: true }).waitFor()
  const { profile } = await api('/api/me', token)
  assert.deepEqual([profile.name, [...profile.allergens].sort()], ['Asha R', ['egg', 'peanut', 'soy']])
  assert.equal(await page.getByLabel('Egg', { exact: true }).isChecked(), true)
  // What they do change is saved, also when it is taken away.
  await page.getByLabel('Soy').uncheck({ force: true })
  await page.getByRole('button', { name: 'Save changes' }).click()
  await page.getByText('Saved', { exact: true }).waitFor()
  assert.deepEqual([...(await api('/api/me', token)).profile.allergens].sort(), ['egg', 'peanut'])
  await page.context().close()
})

test('Genie: the name of a new step fades in as words, never as a solid bar', async () => {
  const token = await newUser()
  const page = await openPage(token)
  let go = () => {}
  const held = new Promise<void>((resolve) => { go = resolve })
  script = async () => { await held; return { text: 'Hello. What do you feel like?' } }
  await page.goto(`${base}#/genie`)
  await page.getByLabel('Message Genie').fill('hello there')
  await page.keyboard.press('Enter')
  const words = page.locator('.doing b')
  await words.waitFor()
  // Held halfway through its entrance, where the light over the words used to be painted without the page behind it.
  await words.evaluate((el) => {
    el.style.animationName = 'none'; void (el as HTMLElement).offsetWidth; el.style.animationName = ''
    for (const a of el.getAnimations({ subtree: true })) { a.pause(); a.currentTime = 120 }
  })
  const picture = (await page.screenshot({ animations: 'allow', clip: (await words.boundingBox())! })).toString('base64')
  const blank = await page.context().newPage()
  const share = await blank.evaluate(async (data) => {
    const image = new Image(); image.src = `data:image/png;base64,${data}`; await image.decode()
    const c = Object.assign(document.createElement('canvas'), { width: image.width, height: image.height }).getContext('2d')!
    c.drawImage(image, 0, 0)
    const { data: px } = c.getImageData(0, 0, image.width, image.height)
    let light = 0
    for (let i = 0; i < px.length; i += 4) if (px[i]! + px[i + 1]! + px[i + 2]! > 200) light++
    return light / (px.length / 4)
  }, picture)
  assert.ok(share > 0.02 && share < 0.5, `${Math.round(share * 100)}% of the label is light`)
  go()
  await page.getByText('What do you feel like?').first().waitFor()
  await page.context().close()
})

test('Genie: Add opens into − 1 + in the same place, closes again, and nothing beside it moves', async () => {
  for (const [width, height] of [[1360, 860], [390, 844]] as const) {
    const token = await newUser()
    const page = await openPage(token, width, height)
    let dish: any
    script = ({ outputs }) => {
      if (outputs.length === 0) return { tools: [{ name: 'get_menu', args: { restaurantId: 'R058' } }] }
      dish = outputs[0].items[0]
      return { text: `**${dish.name}** at ${outputs[0].restaurant.name}: ₹${Number(dish.price)}, about ${dish.etaMinutes} min` }
    }
    await page.goto(`${base}#/genie`)
    await page.getByLabel('Message Genie').fill('What do they have?')
    await page.keyboard.press('Enter')
    const card = page.locator('.suggestion'), add = card.getByRole('button', { name: /^Add / })
    await add.waitFor()
    await page.waitForTimeout(700)
    await add.scrollIntoViewIfNeeded()
    // A slow answer, and every frame of what is beside the button while it is waited for.
    let refuse = true
    await page.route('**/api/cart/items', async (route) => {
      await new Promise((resolve) => setTimeout(resolve, 250))
      return refuse ? route.fulfill({ status: 409, contentType: 'application/json', body: '{"error":{"code":"DISH_NOT_FOUND","message":"That dish is not available."}}' }) : route.fallback()
    })
    await page.evaluate(() => {
      const w = window as any, foot = document.querySelector('.flash-foot')!
      w.places = new Set(); w.on = true
      const look = () => {
        const [price, control] = [...foot.children].map((el) => el.getBoundingClientRect()), box = foot.getBoundingClientRect()
        w.places.add([price!.left, price!.top - box.top, control!.left, control!.top - box.top, control!.width, control!.height, box.height].map(Math.round).join())
        if (w.on) requestAnimationFrame(look)
      }
      look()
    })
    await watchLeaves(page)
    await watchMoves(page)
    await add.click()
    assert.equal(await add.isDisabled(), true, 'one press is one dish')
    await page.waitForFunction(() => !document.querySelector('[data-adding]'))
    assert.equal(await card.locator('.stepper').count() + await page.locator('[data-added]').count(), 0, 'a refusal claims nothing')
    problems.splice(0, problems.length, ...problems.filter((p) => !/409/.test(p)))
    refuse = false
    await moves(page)
    await add.click()
    await card.locator('.stepper').waitFor()
    const opened = await moves(page)
    assert.ok(opened.some((m) => m.on.includes('stepper')) && opened.filter((m) => /translate/.test(m.frames) && m.on.startsWith('BUTTON')).length === 2, 'the two buttons travel out')
    await page.waitForTimeout(500)
    await card.getByRole('button', { name: /^(One less|Remove)/ }).click()
    await add.waitFor()
    // The ring takes 420 ms, and everything on a page is at rest within 700.
    await page.waitForTimeout(700)
    assert.deepEqual((await api('/api/cart', token)).items, [])
    const seen = await page.evaluate(() => { const w = window as any; w.on = false; return { places: [...w.places], leaves: w.leaves.length } })
    assert.equal(seen.places.length, 1, seen.places.join(' | '))
    assert.equal(seen.leaves, 0, 'leaves are for a placed order only')
    const moving = () => page.evaluate(() => document.getAnimations().filter((a) => a.playState === 'running').map((a) => {
      const effect = a.effect as KeyframeEffect, t = effect.getComputedTiming()
      return `${(a as any).animationName ?? (a as any).transitionProperty ?? 'script'} on ${(effect.target as Element)?.className}${effect.pseudoElement ?? ''} at ${Math.round(Number(a.currentTime))} of ${t.endTime}`
    }))
    assert.deepEqual(await moving(), [])
    await page.context().close()
  }
})

test('screens: an Add button that stays says so with a tick, and only when the dish is in the cart', async () => {
  const token = await newUser()
  const page = await openPage(token)
  await page.goto(`${base}#/explore`)
  const add = page.locator('.now-list .adder').first()
  await add.waitFor()
  const width = (await add.boundingBox())!.width
  await add.click()
  await page.locator('.now-list [data-added]').waitFor()
  assert.equal((await api('/api/cart', token)).items.length, 1)
  assert.equal((await add.boundingBox())!.width, width)
  await page.waitForFunction(() => !document.querySelector('[data-added]'))
  assert.equal(await add.isEnabled(), true)
  assert.equal(await page.locator('#thread, .thread').count(), 0, 'no bar under the header')
  await page.context().close()
})

test('nothing above logged a browser error or broke the content security policy', () => {
  assert.deepEqual(problems, [])
})

test('Genie: an allergy can be saved to the account or kept to this chat, with a button for each, beside the dishes', async () => {
  const token = await newUser()
  const page = await openPage(token, 320, 720)
  const say = async (text: string) => { await page.getByLabel('Message Genie').fill(text); await page.getByRole('button', { name: 'Send' }).click() }
  const save = page.getByRole('button', { name: 'Save to my account' })
  const chatOnly = page.getByRole('button', { name: 'Only this chat' })
  const saved = async () => (await api('/api/me', token)).profile.allergens
  // Said on its own: asked at once, while the chat is going on.
  await page.goto(`${base}#/genie`)
  await say("I'm allergic to peanuts")
  await chatOnly.waitFor()
  assert.equal(await save.count(), 1)
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true, 'both fit a small phone')
  await chatOnly.click()
  await page.getByText('OK, only for this chat.').last().waitFor()
  await save.waitFor({ state: 'detached' })
  assert.deepEqual(await saved(), [])
  // Said with a request: the dishes come first and stay usable, and the choice is below them.
  script = ({ outputs }) => {
    if (outputs.length === 0) return { tools: [{ name: 'get_menu', args: { restaurantId: 'R058' } }] }
    const d = outputs[0].items[0]
    return { text: `**${d.name}** at ${outputs[0].restaurant.name}: ₹${Number(d.price)}, about ${d.etaMinutes} min. Would you like it?` }
  }
  await say("I'm allergic to milk, what do they have?")
  await page.locator('.suggestion').first().waitFor()
  await save.waitFor()
  const [card, choice] = [await page.locator('.suggestion').last().boundingBox(), await save.boundingBox()]
  assert.ok(choice!.y >= card!.y + card!.height, 'the choice is under the dishes')
  assert.equal(await page.locator('.trace').filter({ hasText: 'profile_question' }).count(), 0)
  await page.locator('.suggestion').first().getByRole('button', { name: /^Add / }).click()
  await page.locator('.suggestion .stepper').first().waitFor()
  // Leaving and coming back keeps the open question.
  const chat = page.url()
  await page.goto(`${base}#/explore`)
  await page.goto(chat)
  await save.waitFor()
  await save.focus()
  await page.keyboard.press('Enter')
  await page.getByText('Your profile now says to avoid dairy').last().waitFor()
  assert.equal(await save.count(), 0)
  assert.deepEqual(await saved(), ['dairy'])
  await page.goto(`${base}#/account`)
  assert.deepEqual([await page.getByLabel('Dairy').isChecked(), await page.getByLabel('Peanut').isChecked()], [true, false])
  await page.context().close()
})
