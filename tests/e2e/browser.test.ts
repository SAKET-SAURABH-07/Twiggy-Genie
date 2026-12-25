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
  assert.equal(await page.getByLabel('Message Genie').getAttribute('placeholder'), 'Reply to Genie')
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
    await page.waitForTimeout(350)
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
    await page.waitForTimeout(250)
    const found = await page.evaluate(() => ({
      moving: document.getAnimations().filter((a) => a.playState === 'running' && a.timeline === document.timeline).map((a) => (a as CSSAnimation).animationName),
      hidden: [...document.querySelectorAll('main [data-reveal]')].filter((el) => getComputedStyle(el).opacity !== '1').length,
    }))
    assert.deepEqual(found, { moving: [], hidden: 0 }, address)
  }
  await page.context().close()
})

test('redesign: scrolling to the end of Explore reveals every card, and photos that fail become plain tiles', async () => {
  const token = await newUser()
  const page = await openPage(token)
  await page.evaluate(async () => { for (let y = 0; y < document.body.scrollHeight; y += 300) { scrollTo(0, y); await new Promise((r) => setTimeout(r, 40)) } })
  await page.waitForFunction(() => [...document.querySelectorAll('main [data-reveal]')].every((el) => getComputedStyle(el).opacity === '1'))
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

test('nothing above logged a browser error or broke the content security policy', () => {
  assert.deepEqual(problems, [])
})
