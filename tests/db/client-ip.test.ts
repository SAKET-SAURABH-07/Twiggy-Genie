import assert from 'node:assert/strict'
import { test } from 'node:test'
import { networkOf } from '../../src/api/client-ip.ts'
import { loadEnv } from '../../src/server/env.ts'
import { halalOrKosherIn, restrictionsIn } from '../../src/domain/chat-restrictions.ts'

test('one key per IPv4 address and per IPv6 /64', () => {
  assert.equal(networkOf('203.0.113.7'), '203.0.113.7')
  assert.equal(networkOf('::ffff:203.0.113.7'), '203.0.113.7')
  assert.equal(networkOf('2001:db8:1:2::1'), networkOf('2001:0db8:0001:0002:aaaa:bbbb:cccc:dddd'))
  assert.notEqual(networkOf('2001:db8:1:2::1'), networkOf('2001:db8:1:3::1'))
  assert.equal(networkOf('::1'), networkOf('0:0:0:0:0:0:0:1'))
  for (const bad of ['', 'localhost', '1.2.3', '203.0.113.7, 10.0.0.1', '2001:db8::1%eth0x', undefined]) assert.equal(networkOf(bad), null, String(bad))
})

test('Render is recognised, and a trusted header is off unless named', () => {
  const env = (extra: Record<string, string>) => loadEnv({ PORT: '3000', AUTH_TOKENS: '[]', ALLOWED_ORIGINS: '', ...extra }).clientAddress
  assert.deepEqual(env({}), { sharedProxy: false })
  assert.deepEqual(env({ RENDER_EXTERNAL_URL: 'https://x.onrender.com' }), { sharedProxy: true })
  assert.deepEqual(env({ TRUSTED_CLIENT_IP_HEADER: 'X-Real-IP' }), { sharedProxy: false, trustedHeader: 'x-real-ip' })
  assert.throws(() => env({ TRUSTED_CLIENT_IP_HEADER: 'not a header' }), /TRUSTED_CLIENT_IP_HEADER/)
})

test('halal in its other spellings is noticed and never taken for a checked diet', () => {
  for (const word of ['halal', 'hallal', 'halaal', 'zabiha', 'zabihah', 'dhabiha', 'حلال']) {
    assert.deepEqual(halalOrKosherIn(`is this ${word}?`), ['halal'], word)
    const [statement] = restrictionsIn(`I only eat ${word}`).statements
    assert.deepEqual([statement?.type, statement?.type === 'diet' && statement.diet, statement?.type === 'diet' && statement.word], ['diet', null, 'halal'], word)
  }
})
