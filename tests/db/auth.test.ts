import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { describe, test } from 'node:test'
import {
  createTokenVerifier,
  DatabaseIdentityError,
  hashToken,
  isUuid,
  isValidPrincipal,
  mintToken,
  requireDatabasePrincipal,
  toDatabasePrincipal,
  type TokenVerifier,
} from '../../src/domain/auth.ts'
import { authenticateDatabaseBearer, extractBearerToken } from '../../src/api/auth.ts'
import { loadEnv } from '../../src/server/env.ts'

const now = Date.UTC(2027, 0, 1)
const nowSeconds = Math.floor(now / 1000)

describe('token verification records', () => {
  test('accepts a valid token and rejects missing, unknown, expired and revoked tokens', () => {
    const valid = mintToken('user-alice', 7, now)
    const expired = mintToken('user-old', -1, now)
    const revokedToken = mintToken('user-revoked', 7, now)
    const revoked = {
      ...revokedToken.record,
      revoked_at: new Date(now - 1_000).toISOString(),
    }
    const verify = createTokenVerifier([valid.record, expired.record, revoked], () => now)

    assert.deepEqual(verify(valid.token), {
      userId: 'user-alice',
      expiresAt: Math.floor(Date.parse(valid.record.expires_at) / 1000),
    })
    assert.equal(verify(''), null)
    assert.equal(verify('tg_not-a-real-token'), null)
    assert.equal(verify(hashToken(valid.token)), null)
    assert.equal(verify(expired.token), null)
    // A revoked record is rejected even if its expiry is still in the future.
    assert.equal(verify(revokedToken.token), null)
  })

  test('rejects a record whose revoked_at is a non-null value regardless of time', () => {
    const token = mintToken('user-future-revoke', 7, now)
    token.record.revoked_at = new Date(now + 86_400_000).toISOString()
    const verify = createTokenVerifier([token.record], () => now)
    assert.equal(verify(token.token), null)
  })

  test('static AUTH_TOKENS parsing accepts an optional revocation timestamp', () => {
    const record = mintToken('user-alice', 7, now).record
    const revokedAt = new Date(now).toISOString()
    const env = loadEnv({
      PORT: '3000',
      ALLOWED_ORIGINS: 'https://app.example.test',
      AUTH_TOKENS: JSON.stringify([{ ...record, revoked_at: revokedAt }]),
    } as NodeJS.ProcessEnv)
    assert.equal(env.tokens[0]?.revoked_at, revokedAt)
    assert.throws(
      () =>
        loadEnv({
          PORT: '3000',
          ALLOWED_ORIGINS: '',
          AUTH_TOKENS: JSON.stringify([{ ...record, revoked_at: 'not-a-date' }]),
        } as NodeJS.ProcessEnv),
      /Invalid AUTH_TOKENS/,
    )
  })
})

describe('principal validation and database identity boundary', () => {
  test('a Promise is never a valid principal and expired or malformed values are rejected', async () => {
    const valid = { userId: 'user-alice', expiresAt: nowSeconds + 60 }
    assert.equal(isValidPrincipal(valid, now), true)
    assert.equal(isValidPrincipal(Promise.resolve(valid), now), false)
    assert.equal(isValidPrincipal({ ...valid, expiresAt: nowSeconds }, now), false)
    assert.equal(isValidPrincipal({ ...valid, expiresAt: Number.NaN }, now), false)
    assert.equal(isValidPrincipal({ ...valid, userId: '' }, now), false)
    assert.equal(isValidPrincipal(null, now), false)
    // An awaited promise still has to resolve to a valid principal.
    assert.equal(isValidPrincipal(await Promise.resolve(valid), now), true)
  })

  test('database principals require canonical UUIDs and never coerce Phase 0 identities', () => {
    const expiresAt = nowSeconds + 3600
    for (const userId of [
      'phase0-alice',
      'user-alice',
      'not-a-uuid',
      '123e4567-e89b-12d3-a456-42661417400g',
      ' 123e4567-e89b-12d3-a456-426614174000 ',
      '',
    ]) {
      assert.equal(isUuid(userId), false, userId)
      assert.equal(toDatabasePrincipal({ userId, expiresAt }, now), null, userId)
      assert.throws(
        () => requireDatabasePrincipal({ userId, expiresAt }, now),
        (error: unknown) =>
          error instanceof DatabaseIdentityError &&
          error.code === 'INVALID_DATABASE_IDENTITY' &&
          error.status === 403 &&
          (userId.length === 0 || !error.message.includes(userId)),
        userId,
      )
    }

    const id = randomUUID()
    const principal = { userId: id, expiresAt }
    assert.equal(isUuid(id), true)
    const databasePrincipal = requireDatabasePrincipal(principal, now)
    assert.equal(databasePrincipal.userId, id)
    assert.equal(toDatabasePrincipal(principal, now)?.userId, id)
    // Validation does not lowercase or otherwise rewrite a canonical UUID.
    assert.equal(toDatabasePrincipal({ userId: id.toUpperCase(), expiresAt }, now)?.userId, id.toUpperCase())
    // A UUID principal that is already expired is rejected too.
    assert.equal(toDatabasePrincipal({ userId: id, expiresAt: nowSeconds - 1 }, now), null)
    assert.throws(() => requireDatabasePrincipal({ userId: id, expiresAt: nowSeconds }, now), DatabaseIdentityError)
  })
})

describe('database REST bearer boundary', () => {
  test('extracts only a strict Bearer header', () => {
    assert.equal(extractBearerToken('Bearer abc-123_x.y'), 'abc-123_x.y')
    assert.equal(extractBearerToken('bearer abc'), 'abc')
    assert.equal(extractBearerToken('Basic abc'), null)
    assert.equal(extractBearerToken('Bearer'), null)
    assert.equal(extractBearerToken(undefined), null)
  })

  test('awaits verification and maps failures and non-UUID static identities to controlled errors', async () => {
    const validUuid = randomUUID()
    const expiresAt = nowSeconds + 3600
    const calls: string[] = []
    const verify: TokenVerifier = async (raw) => {
      calls.push(raw)
      await new Promise((resolve) => setTimeout(resolve, 1))
      if (raw === 'valid-uuid') return { userId: validUuid, expiresAt }
      if (raw === 'phase0-static') return { userId: 'phase0-alice', expiresAt }
      if (raw === 'expired') return { userId: validUuid, expiresAt: nowSeconds - 1 }
      if (raw === 'rejects') throw new Error('backend failure')
      return null
    }

    for (const header of [undefined, '', 'Basic abc', 'Bearer']) {
      const result = await authenticateDatabaseBearer(header, verify, now)
      assert.equal(result.ok, false)
      if (!result.ok) {
        assert.equal(result.status, 401)
        assert.equal(result.code, 'UNAUTHENTICATED')
      }
    }
    assert.equal(calls.length, 0)

    for (const token of ['missing', 'expired', 'rejects']) {
      const result = await authenticateDatabaseBearer(`Bearer ${token}`, verify, now)
      assert.equal(result.ok, false, token)
      if (!result.ok) {
        assert.equal(result.status, 401)
        assert.equal(result.code, 'UNAUTHENTICATED')
      }
      assert.ok(calls.includes(token), token)
    }

    const staticResult = await authenticateDatabaseBearer('Bearer phase0-static', verify, now)
    assert.equal(staticResult.ok, false)
    if (!staticResult.ok) {
      assert.equal(staticResult.status, 403)
      assert.equal(staticResult.code, 'INVALID_DATABASE_IDENTITY')
      assert.ok(!staticResult.message.includes('phase0-alice'))
    }

    const validResult = await authenticateDatabaseBearer('Bearer valid-uuid', verify, now)
    assert.equal(validResult.ok, true)
    if (validResult.ok) {
      assert.equal(validResult.principal.userId, validUuid)
    }
  })
})
