import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import type { AddressInfo } from 'node:net'
import { after, before, describe, test } from 'node:test'
import { promisify } from 'node:util'
import { createMCPClient } from '@ai-sdk/mcp'
import { serve, type ServerType } from '@hono/node-server'
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client'
import { Client as V1Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport as V1Transport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { mintToken } from '../../src/domain/auth.ts'
import { createApp } from '../../src/server/app.ts'

const alice = mintToken('user-alice')
const bob = mintToken('user-bob')
const expired = mintToken('user-old', -1)

let server: ServerType
let url: string
const wire: { method: string; protocol: string | null }[] = []

before(async () => {
  const app = createApp({
    tokens: [alice.record, bob.record, expired.record],
    allowedOriginHostnames: ['app.example.test'],
  })
  const fetch = async (req: Request) => {
    const body = req.method === 'POST' ? await req.clone().json().catch(() => ({})) : {}
    wire.push({ method: body.method ?? req.method, protocol: req.headers.get('mcp-protocol-version') })
    return app.fetch(req)
  }
  await new Promise<void>((ok) => {
    server = serve({ fetch, port: 0, hostname: '127.0.0.1' }, () => ok())
  })
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp`
})
after(() => void server.close())

const headers = (token: string) => ({ Authorization: `Bearer ${token}` })
const rpc = (extra: Record<string, string>, body?: unknown, target = url) =>
  fetch(target, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...extra },
    body: JSON.stringify(body ?? { jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
  })

const inspector = async (args: string[]) => {
  try {
    const r = await promisify(execFile)(
      process.execPath,
      [
        'node_modules/@modelcontextprotocol/inspector/clients/launcher/build/index.js',
        '--cli',
        url,
        '--transport',
        'http',
        ...args,
      ],
      { timeout: 60_000 },
    )
    return { code: 0, out: r.stdout + r.stderr }
  } catch (e: any) {
    return { code: e.code ?? 1, out: `${e.stdout}${e.stderr}` }
  }
}

describe('check 1: Inspector CLI', () => {
  const auth = ['--header', `Authorization: Bearer ${alice.token}`]
  test('lists whoami', async () => {
    const r = await inspector([...auth, '--method', 'tools/list'])
    assert.equal(r.code, 0, r.out)
    assert.match(r.out, /"whoami"/)
  })
  test('calls whoami', async (t) => {
    wire.length = 0
    const r = await inspector([...auth, '--method', 'tools/call', '--tool-name', 'whoami'])
    assert.equal(r.code, 0, r.out)
    assert.match(r.out, /user-alice/)
    t.diagnostic(`wire: ${seen()}`)
  })
  test('fails without a token, and the HTTP status is 401', async () => {
    const r = await inspector(['--method', 'tools/list'])
    assert.notEqual(r.code, 0, r.out)
    const res = await rpc({})
    assert.equal(res.status, 401)
    assert.equal(res.headers.get('www-authenticate'), 'Bearer')
  })
})

test('check 2: v2 client 2.5.0 pinned to 2026-07-28', async () => {
  const client = new Client({ name: 'v2', version: '0' }, { versionNegotiation: { mode: { pin: '2026-07-28' } } })
  wire.length = 0
  await client.connect(new StreamableHTTPClientTransport(new URL(url), { requestInit: { headers: headers(alice.token) } }))
  assert.equal(client.getNegotiatedProtocolVersion(), '2026-07-28')
  assert.equal(client.getProtocolEra(), 'modern')
  const res = await client.callTool({ name: 'whoami', arguments: {} })
  assert.deepEqual(res.structuredContent, { user_id: 'user-alice' })
  assert.ok(wire.some((w) => w.method === 'server/discover'))
  assert.ok(!wire.some((w) => w.method === 'initialize'))
  await client.close()
})

const seen = () => [...new Set(wire.map((w) => `${w.method}@${w.protocol ?? '-'}`))].join(' ')

test('check 3: 1.x SDK (2025-era) client', async (t) => {
  const client = new V1Client({ name: 'v1', version: '0' })
  const transport = new V1Transport(new URL(url), { requestInit: { headers: headers(alice.token) } })
  wire.length = 0
  await client.connect(transport)
  assert.match(transport.protocolVersion ?? '', /^2025-/)
  assert.ok(wire.some((w) => w.method === 'initialize'))
  assert.deepEqual((await client.listTools()).tools.map((t) => t.name), ['whoami', 'search_restaurants', 'get_menu', 'add_to_cart', 'view_cart', 'preview_order', 'place_order', 'track_order', 'cancel_order', 'list_orders', 'get_usual_order', 'update_cart_item', 'clear_cart'])
  const res = await client.callTool({ name: 'whoami', arguments: {} })
  assert.deepEqual(res.structuredContent, { user_id: 'user-alice' })
  t.diagnostic(`negotiated ${transport.protocolVersion}; wire: ${seen()}`)
  await client.close()
})

test('check 4: AI SDK client', async (t) => {
  wire.length = 0
  const client = await createMCPClient({ transport: { type: 'http', url, headers: headers(bob.token) } })
  const tools = await client.tools()
  assert.deepEqual(Object.keys(tools), ['whoami', 'search_restaurants', 'get_menu', 'add_to_cart', 'view_cart', 'preview_order', 'place_order', 'track_order', 'cancel_order', 'list_orders', 'get_usual_order', 'update_cart_item', 'clear_cart'])
  const res: any = await tools['whoami']!.execute!({}, { toolCallId: '1', messages: [], context: {} })
  assert.match(JSON.stringify(res), /user-bob/)
  t.diagnostic(`wire: ${seen()}`)
  await client.close()
})

describe('check 6: identity and Origin', () => {
  const whoami = async (token: string, args: Record<string, unknown> = {}) => {
    const client = new Client({ name: 't', version: '0' })
    await client.connect(new StreamableHTTPClientTransport(new URL(url), { requestInit: { headers: headers(token) } }))
    const res = await client.callTool({ name: 'whoami', arguments: args })
    await client.close()
    return res
  }
  test('two tokens give two users', async () => {
    assert.deepEqual((await whoami(alice.token)).structuredContent, { user_id: 'user-alice' })
    assert.deepEqual((await whoami(bob.token)).structuredContent, { user_id: 'user-bob' })
  })
  test('a user id in the arguments cannot change identity', async () => {
    const res = await whoami(alice.token, { user_id: 'user-bob', userId: 'user-bob' })
    assert.deepEqual(res.structuredContent, { user_id: 'user-alice' })
  })
  test('foreign, lookalike, null and malformed origins get 403 without echo', async () => {
    for (const origin of ['https://evil.example', 'https://app.example.test.evil.example', 'null', 'canary-junk']) {
      const res = await rpc({ ...headers(alice.token), origin })
      assert.equal(res.status, 403, origin)
      const text = await res.text()
      assert.ok(!text.includes('evil') && !text.includes('canary'), text)
    }
  })
  test('foreign origin without a token is still 403', async () => {
    assert.equal((await rpc({ origin: 'https://evil.example' })).status, 403)
  })
  test('allow-listed origin passes', async () => {
    const res = await rpc({ ...headers(alice.token), origin: 'https://app.example.test' })
    assert.notEqual(res.status, 403)
    assert.notEqual(res.status, 401)
  })
})

describe('authentication edges', () => {
  test('bad, expired, cookie-only, query-string and non-Bearer credentials get 401', async () => {
    const cases: [Record<string, string>, string?][] = [
      [headers('tg_wrong')],
      [headers(expired.token)],
      [headers(alice.record.token_hash)],
      [{ cookie: `token=${alice.token}` }],
      [{ authorization: `Basic ${alice.token}` }],
      [{}, `${url}?access_token=${alice.token}`],
    ]
    for (const [h, target] of cases) assert.equal((await rpc(h, undefined, target)).status, 401, JSON.stringify(h))
  })
  test('GET and DELETE: 401 without a token, 405 with one', async () => {
    for (const method of ['GET', 'DELETE']) {
      assert.equal((await fetch(url, { method })).status, 401)
      assert.equal((await fetch(url, { method, headers: headers(alice.token) })).status, 405)
    }
  })
})
