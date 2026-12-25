/** M-06: sign-up and evaluation tokens are limited per address and overall. MCP is not. */
import assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import { createHarness } from '../../support/harness.ts'

const h = createHarness()
const evalBody = JSON.stringify({ diet: 'veg', allergens: [], city: 'Bengaluru' })
const post = (base: string, path: string, body: string, headers: Record<string, string> = {}) => fetch(base + path, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body })
let accounts = 0
const signup = (base: string, path = '/api/signup') => post(base, path, JSON.stringify({ email: `limit${++accounts}@example.test`, password: 'long-enough-1', name: 'A', deliveryAddress: 'B', city: 'Bengaluru', dietaryPreference: 'veg' }))

describe('limits on making accounts', () => {
  test('evaluation tokens stop at the address limit, say when to retry, and leave the rest working', async () => {
    const base = await h.listen({ accountLimits: { evalPerIp: 3 } })
    let token = ''
    for (let i = 0; i < 3; i++) { const made = await post(base, '/api/eval/token', evalBody); assert.equal(made.status, 200); token = ((await made.json()) as any).token }
    const refused = await post(base, '/api/eval/token', evalBody)
    assert.equal(refused.status, 429)
    const wait = Number(refused.headers.get('retry-after'))
    assert.ok(wait > 0 && wait <= 600)
    assert.equal(((await refused.json()) as any).error.code, 'TOO_MANY_REQUESTS')
    assert.equal((await fetch(`${base}/api/me`, { headers: { authorization: `Bearer ${token}` } })).status, 200)
    assert.equal((await signup(base)).status, 201, 'sign-up has its own count')
    const mcp = await h.mcp(token, base)
    for (let i = 0; i < 40; i++) assert.equal((await mcp.call('view_cart')).isError, false)
    await mcp.client.close()
  })

  test('both sign-up addresses share one count', async () => {
    const base = await h.listen({ accountLimits: { signupPerIp: 2 } })
    assert.deepEqual([(await signup(base)).status, (await signup(base, '/api/auth/signup')).status, (await signup(base)).status, (await signup(base, '/api/auth/signup')).status], [201, 201, 429, 429])
  })

  test('the overall limit applies whoever asks', async () => {
    const base = await h.listen({ accountLimits: { evalPerIp: 100, evalOverall: 2 } })
    const statuses = []
    for (let i = 0; i < 3; i++) statuses.push((await post(base, '/api/eval/token', evalBody)).status)
    assert.deepEqual(statuses, [200, 200, 429])
  })

  test('a made-up forwarding header neither avoids the limit nor uses up someone else’s', async () => {
    const base = await h.listen({ accountLimits: { evalPerIp: 2 } })
    const statuses = []
    for (let i = 0; i < 3; i++) statuses.push((await post(base, '/api/eval/token', evalBody, { 'x-forwarded-for': `203.0.113.${i}`, 'cf-connecting-ip': `203.0.113.${i}`, 'true-client-ip': `203.0.113.${i}` })).status)
    assert.deepEqual(statuses, [200, 200, 429])
  })

  test('behind a host whose address is shared, only the overall limit counts', async () => {
    const base = await h.listen({ clientAddress: { sharedProxy: true }, accountLimits: { evalPerIp: 1, evalOverall: 3 } })
    const statuses = []
    for (let i = 0; i < 4; i++) statuses.push((await post(base, '/api/eval/token', evalBody, { 'x-forwarded-for': '203.0.113.9' })).status)
    assert.deepEqual(statuses, [200, 200, 200, 429])
  })

  test('a header the operator trusts is used when it holds one address', async () => {
    const base = await h.listen({ clientAddress: { sharedProxy: true, trustedHeader: 'x-real-ip' }, accountLimits: { evalPerIp: 1 } })
    const from = async (ip: string) => (await post(base, '/api/eval/token', evalBody, { 'x-real-ip': ip })).status
    assert.deepEqual([await from('203.0.113.1'), await from('203.0.113.1'), await from('203.0.113.2'), await from('not an ip'), await from('not an ip')], [200, 429, 200, 200, 200])
    assert.deepEqual([await from('2001:db8:1:2::1'), await from('2001:db8:1:2:ffff::9'), await from('2001:db8:1:3::1')], [200, 429, 200], 'one IPv6 network counts once')
  })
})
