import assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import {
  REDACTED_VALUE,
  sanitizeToolCallMetadata,
} from '../../src/domain/tool-call-metadata.ts'

describe('sanitizeToolCallMetadata', () => {
  test('redacts sensitive keys at any depth without touching safe metadata', () => {
    const input = {
      id: 'call_1',
      name: 'add_to_cart',
      arguments: {
        dish_id: 'D0001',
        quantity: 2,
        max_tokens: 256,
        authorization: 'Bearer raw-secret',
        headers: { 'x-api-key': 'key-123', cookie: 'session=abc', accept: 'application/json' },
      },
    }
    const output = sanitizeToolCallMetadata(input)

    assert.equal(output.arguments.dish_id, 'D0001')
    assert.equal(output.arguments.quantity, 2)
    assert.equal(output.arguments.max_tokens, 256)
    assert.equal(output.arguments.authorization, REDACTED_VALUE)
    assert.equal(output.arguments.headers['x-api-key'], REDACTED_VALUE)
    assert.equal(output.arguments.headers.cookie, REDACTED_VALUE)
    assert.equal(output.arguments.headers.accept, 'application/json')
    // Input is not mutated.
    assert.equal(input.arguments.authorization, 'Bearer raw-secret')
  })

  test('redacts bearer tokens, Twiggy tokens, JWTs and URL secret query parameters in strings', () => {
    const rawTwiggyToken = 'tg_' + 'A'.repeat(43)
    const jwt = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ1c2VyLTEifQ.signaturePart123'
    const input = [
      'Authorization: Bearer abc.def-123',
      `token=${rawTwiggyToken}`,
      `https://example.test/cb?access_token=abc123&next=/home&api_key=key456`,
      `jwt ${jwt}`,
    ]
    const output = sanitizeToolCallMetadata(input) as string[]

    assert.equal(output[0], `Authorization: Bearer ${REDACTED_VALUE}`)
    assert.ok(!output[1]!.includes(rawTwiggyToken))
    assert.match(output[1]!, new RegExp(REDACTED_VALUE.replace(/[[\]]/g, '\\$&')))
    assert.ok(!output[2]!.includes('abc123'))
    assert.ok(!output[2]!.includes('key456'))
    assert.match(output[2]!, /next=\/home/)
    assert.ok(!output[3]!.includes(jwt))
  })

  test('handles circular references, dates and bigints as JSON-safe values', () => {
    const circular: Record<string, unknown> = { name: 'x' }
    circular['self'] = circular
    const out = sanitizeToolCallMetadata({
      circular,
      at: new Date('2026-12-22T00:00:00.000Z'),
      big: 10n,
      loop: [circular],
    })
    assert.equal(out.circular.self, '[Circular]')
    assert.equal(out.at, '2026-12-22T00:00:00.000Z')
    assert.equal(out.big, '10')
    assert.equal((out.loop[0] as Record<string, unknown>)['name'], 'x')
  })

  test('redacts password_hash, token_hash and sensitive header keys at any depth and casing', () => {
    const secret = 'must-not-survive'
    const input = {
      Password: secret,
      password_hash: secret,
      'Password-Hash': secret,
      passwordHash: secret,
      token: secret,
      token_hash: secret,
      TokenHash: secret,
      'TOKEN-HASH': secret,
      authorization: `Bearer ${secret}`,
      'Set-Cookie': `session=${secret}`,
      nested: {
        deeper: [
          { PASSWORD_HASH: secret },
          { 'Token-Hash': secret },
          { 'set-cookie': [`session=${secret}`, 'other=value'] },
          { Authorization: `Bearer ${secret}` },
        ],
      },
    }
    const out = sanitizeToolCallMetadata(input) as Record<string, any>

    const serialized = JSON.stringify(out)
    assert.ok(!serialized.includes(secret), serialized)
    for (const key of [
      'Password',
      'password_hash',
      'Password-Hash',
      'passwordHash',
      'token',
      'token_hash',
      'TokenHash',
      'TOKEN-HASH',
      'authorization',
      'Set-Cookie',
    ]) {
      assert.equal(out[key], REDACTED_VALUE, key)
    }
    for (const item of out.nested.deeper) {
      const firstValue = Object.values(item)[0]
      if (Array.isArray(firstValue)) {
        assert.equal(firstValue[0], REDACTED_VALUE)
        assert.equal(firstValue[1], 'other=value')
      } else {
        assert.equal(firstValue, REDACTED_VALUE)
      }
    }
  })

  test('redacts embedded tg_ tokens and secret URL parameters without touching harmless fields', () => {
    const rawTwiggyToken = 'tg_' + 'B'.repeat(43)
    const hashValue = 'c'.repeat(64)
    const input = {
      message: `prefix ${rawTwiggyToken} suffix`,
      underscored: `auth_${rawTwiggyToken}_tail`,
      url: `https://example.test/callback?token_hash=${hashValue}&next=/home`,
      harmless: {
        max_tokens: 256,
        token_count: 12,
        token_budget: 99,
        hashtag: '#food',
        hash: 'public-value',
        author: 'chef',
        keyboard: 'qwerty',
      },
    }
    const out = sanitizeToolCallMetadata(input)

    assert.ok(!out.message.includes(rawTwiggyToken))
    assert.ok(out.message.includes('prefix'))
    assert.ok(out.message.includes('suffix'))
    assert.ok(!out.underscored.includes(rawTwiggyToken))
    assert.ok(!out.url.includes(hashValue))
    assert.ok(out.url.includes(`token_hash=${REDACTED_VALUE}`))
    assert.ok(out.url.includes('next=/home'))
    assert.deepEqual(out.harmless, input.harmless)
  })
})
