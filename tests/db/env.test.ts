import assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import { loadDatabaseEnv, requireDatabaseUrl } from '../../src/db/env.ts'

describe('DATABASE_URL validation', () => {
  test('accepts postgres:// and postgresql:// URLs with host and database', () => {
    assert.equal(
      requireDatabaseUrl('postgres://user:pass@localhost:5432/twiggy_genie'),
      'postgres://user:pass@localhost:5432/twiggy_genie',
    )
    assert.equal(
      requireDatabaseUrl('  postgresql://user@db.example.com/app?sslmode=require  '),
      'postgresql://user@db.example.com/app?sslmode=require',
    )
    assert.deepEqual(loadDatabaseEnv({ DATABASE_URL: 'postgres://localhost/app' } as NodeJS.ProcessEnv), {
      databaseUrl: 'postgres://localhost/app',
    })
  })

  test('rejects missing, empty and whitespace-only values', () => {
    for (const value of [undefined, '', '   ']) {
      assert.throws(() => requireDatabaseUrl(value), /Missing required environment variable: DATABASE_URL/)
    }
    assert.throws(() => loadDatabaseEnv({} as NodeJS.ProcessEnv), /Missing required environment variable: DATABASE_URL/)
  })

  test('rejects non-PostgreSQL URLs and URLs without host or database name', () => {
    for (const value of [
      'not a url',
      'mysql://user:pass@localhost:3306/app',
      'http://localhost:5432/app',
      'postgres:///app',
      'postgres://localhost',
      'postgres://localhost/',
      'postgres://user:secret@localhost:5432/',
    ]) {
      assert.throws(() => requireDatabaseUrl(value), /Invalid DATABASE_URL/, value)
    }
  })

  test('never echoes credentials or the raw URL in errors', () => {
    const canary = 'CANARY-PASSWORD-123'
    assert.throws(
      () => requireDatabaseUrl(`mysql://user:${canary}@localhost/app`),
      (error: unknown) => {
        assert.ok(error instanceof Error)
        assert.ok(!error.message.includes(canary))
        assert.ok(!error.message.includes('mysql://'))
        return true
      },
    )
  })

  test('supports a custom variable name for test databases', () => {
    assert.throws(
      () => requireDatabaseUrl(undefined, 'TEST_DATABASE_URL'),
      /Missing required environment variable: TEST_DATABASE_URL/,
    )
    assert.equal(requireDatabaseUrl('postgres://localhost/test_db', 'TEST_DATABASE_URL'), 'postgres://localhost/test_db')
  })
})
