import { createHash, randomBytes } from 'node:crypto'

/**
 * One row of the `auth_tokens` table or a Phase 0 static environment record.
 * `revoked_at` is optional because Phase 0 never populates it.
 */
export type TokenRecord = {
  token_hash: string
  user_id: string
  expires_at: string
  revoked_at?: string | null
}

/** Authenticated identity. `expiresAt` is epoch seconds, matching MCP authInfo. */
export type Principal = { userId: string; expiresAt: number }

export const hashToken = (raw: string) => createHash('sha256').update(raw).digest('hex')

export function mintToken(userId: string, ttlDays = 7, now = Date.now()) {
  const token = `tg_${randomBytes(32).toString('base64url')}`
  const record: TokenRecord = {
    token_hash: hashToken(token),
    user_id: userId,
    expires_at: new Date(now + ttlDays * 86_400_000).toISOString(),
  }
  return { token, record }
}

/**
 * Verifiers may be synchronous (Phase 0 in-memory records) or asynchronous
 * (database-backed). Callers must await the result and validate the resolved
 * value before treating it as a principal.
 */
export type TokenVerifier = (raw: string) => Principal | null | Promise<Principal | null>

export function createTokenVerifier(records: TokenRecord[], now: () => number = Date.now) {
  const byHash = new Map(records.map((record) => [record.token_hash, record]))
  return (raw: string): Principal | null => {
    if (typeof raw !== 'string' || raw.length === 0) return null
    const row = byHash.get(hashToken(raw))
    if (!row) return null
    // Any non-null revocation marker rejects the token. Static Phase 0 records
    // do not normally carry this field; database-backed records always use it.
    if (row.revoked_at !== undefined && row.revoked_at !== null) return null
    const expiresMs = Date.parse(row.expires_at)
    if (!(expiresMs > now())) return null
    return { userId: row.user_id, expiresAt: Math.floor(expiresMs / 1000) }
  }
}

/**
 * Validates a resolved verifier result. A Promise is an object without these
 * properties, so an un-awaited verifier result can never pass this check.
 */
export function isValidPrincipal(value: unknown, nowMs: number = Date.now()): value is Principal {
  if (typeof value !== 'object' || value === null) return false
  const candidate = value as Record<string, unknown>
  return (
    typeof candidate['userId'] === 'string' &&
    candidate['userId'].length > 0 &&
    typeof candidate['expiresAt'] === 'number' &&
    Number.isFinite(candidate['expiresAt']) &&
    candidate['expiresAt'] * 1000 > nowMs
  )
}

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

declare const databaseUserIdBrand: unique symbol

/** A canonical UUID suitable for PostgreSQL `uuid` columns and parameters. */
export type DatabaseUserId = string & { readonly [databaseUserIdBrand]: 'database-user' }

/** A principal whose userId has been verified as a UUID before any database query. */
export type DatabasePrincipal = Omit<Principal, 'userId'> & { userId: DatabaseUserId }

/** True only for canonical 8-4-4-4-12 hexadecimal UUID strings. Does not coerce input. */
export function isUuid(value: unknown): value is DatabaseUserId {
  return typeof value === 'string' && UUID_PATTERN.test(value) && value === value.trim()
}

/**
 * Controlled error for database-facing code that receives a non-UUID identity.
 * It intentionally does not echo the untrusted identifier.
 */
export class DatabaseIdentityError extends Error {
  readonly code = 'INVALID_DATABASE_IDENTITY'
  readonly status = 403

  constructor() {
    super('A database-backed user identity is required for this operation.')
    this.name = 'DatabaseIdentityError'
  }
}

/**
 * Returns the principal only when it is unexpired and has a canonical UUID
 * identity. Phase 0 static ids such as `phase0-alice` or `user-alice` are
 * intentionally rejected here; they remain usable for MCP compatibility only.
 */
export function toDatabasePrincipal(
  principal: Principal,
  nowMs: number = Date.now(),
): DatabasePrincipal | null {
  if (!isValidPrincipal(principal, nowMs)) return null
  if (!isUuid(principal.userId)) return null
  return principal as DatabasePrincipal
}

/** Throws a controlled 403-style error instead of letting a UUID reach PostgreSQL. */
export function requireDatabasePrincipal(
  principal: Principal,
  nowMs: number = Date.now(),
): DatabasePrincipal {
  const validated = toDatabasePrincipal(principal, nowMs)
  if (!validated) throw new DatabaseIdentityError()
  return validated
}
