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

const OPEN_ALL_DAY = sql`UPDATE restaurants SET open_hours = '00:00-23:59' WHERE open_hours = '10:00-23:00'`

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
  await page.getByText('Prepared your order for review').waitFor()
  await page.getByText('Your biryani is ready to review.').first().waitFor()
  // The cart panel beside the chat and the tool trace show the same facts.
  assert.match(await page.getByLabel('Your cart').innerText(), /Biryani/)
  await page.getByText('3 tool calls').click()
  assert.match(await page.locator('.trace ol').innerText(), /search_restaurants.*dishQuery: biryani[\s\S]*preview_order/)
  await page.getByRole('link', { name: 'Review first' }).click()
  await page.getByRole('button', { name: /^Confirm order/ }).click()
  await page.locator('.timeline').waitFor()
  await page.goto(`${base}#/genie`)
  await page.locator('.earlier a').first().click()
  await page.locator('.track-card').waitFor()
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
  for (const width of [320, 390, 768, 1024, 1920]) {
    await page.setViewportSize({ width, height: 800 })
    for (const address of ['#/explore', '#/restaurant/R058', '#/cart', '#/review', '#/genie', '#/orders', '#/account', '#/developer']) {
      await page.goto(base + address)
      await page.waitForTimeout(150)
      const found = await page.evaluate(() => ({
        overflow: document.documentElement.scrollWidth - innerWidth,
        unnamed: [...document.querySelectorAll('button, a, input, select, textarea')].filter((el) => {
          const input = el as HTMLInputElement
          return !(el.textContent?.trim() || el.getAttribute('aria-label') || input.labels?.length)
        }).length,
        headings: document.querySelectorAll('h1').length,
      }))
      assert.deepEqual(found, { overflow: 0, unnamed: 0, headings: 1 }, `${address} at ${width}px`)
    }
  }
  await page.context().close()
})

test('nothing above logged a browser error or broke the content security policy', () => {
  assert.deepEqual(problems, [])
})
