import assert from 'node:assert/strict'
import type { AddressInfo } from 'node:net'
import { after, before, describe, test } from 'node:test'
import { serve, type ServerType } from '@hono/node-server'
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client'
import type { TokenVerifier } from '../../src/domain/auth.ts'
import { createApp } from '../../src/server/app.ts'

const validToken = 'async-valid-token'
const nullToken = 'async-null-token'
const rejectedToken = 'async-rejected-token'
const expiredToken = 'async-expired-token'
const malformedToken = 'async-malformed-token'
const futureExpiry = Math.floor(Date.now() / 1000) + 3600
const calls: string[] = []

const verifier: TokenVerifier = async (raw) => {
  calls.push(raw)
  await new Promise((resolve) => setTimeout(resolve, 5))
  if (raw === validToken) return { userId: 'user-async-alice', expiresAt: futureExpiry }
  if (raw === expiredToken) {
    return { userId: 'user-old', expiresAt: Math.floor(Date.now() / 1000) - 1 }
  }
  if (raw === rejectedToken) throw new Error('simulated verifier failure')
  if (raw === malformedToken) return { userId: '', expiresAt: futureExpiry }
  return null
}

let server: ServerType
let url: string

before(async () => {
  const app = createApp({
    verifier,
    allowedOriginHostnames: ['app.example.test'],
  })
  await new Promise<void>((resolve) => {
    server = serve({ fetch: app.fetch, port: 0, hostname: '127.0.0.1' }, () => resolve())
  })
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp`
})

after(() => void server.close())

const headers = (token: string) => ({ Authorization: `Bearer ${token}` })
const rpc = (extra: Record<string, string>, target = url) =>
  fetch(target, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      ...extra,
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
  })

describe('async MCP token verification', () => {
  test('awaits the verifier before accepting the request and preserves identity', async () => {
    const client = new Client(
      { name: 'async-test', version: '0' },
      { versionNegotiation: { mode: { pin: '2026-07-28' } } },
    )
    await client.connect(
      new StreamableHTTPClientTransport(new URL(url), {
        requestInit: { headers: headers(validToken) },
      }),
    )
    const result = await client.callTool({ name: 'whoami', arguments: {} })
    assert.deepEqual(result.structuredContent, { user_id: 'user-async-alice' })
    await client.close()
    assert.ok(calls.includes(validToken))
  })

  test('a resolved null is 401, not a truthy Promise treated as authenticated', async () => {
    const res = await rpc(headers(nullToken))
    assert.equal(res.status, 401)
    assert.equal(res.headers.get('www-authenticate'), 'Bearer')
    assert.ok(calls.includes(nullToken))
  })

  test('rejected verification, expired and malformed async principals are 401', async () => {
    for (const token of [rejectedToken, expiredToken, malformedToken]) {
      const res = await rpc(headers(token))
      assert.equal(res.status, 401, token)
      assert.equal(res.headers.get('www-authenticate'), 'Bearer')
      assert.ok(calls.includes(token))
    }
  })

  test('missing tokens are 401 without invoking the verifier', async () => {
    const before = calls.length
    const res = await rpc({})
    assert.equal(res.status, 401)
    assert.equal(calls.length, before)
  })

  test('Origin rejection still happens before async verification', async () => {
    const before = calls.length
    const res = await rpc({ ...headers(validToken), origin: 'https://evil.example' })
    assert.equal(res.status, 403)
    assert.equal(calls.length, before)
  })

  test('GET and DELETE keep their 401/405 behaviour with async verification', async () => {
    for (const method of ['GET', 'DELETE']) {
      assert.equal((await fetch(url, { method })).status, 401)
      assert.equal((await fetch(url, { method, headers: headers(validToken) })).status, 405)
    }
  })
})
