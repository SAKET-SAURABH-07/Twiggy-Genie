import { eq } from 'drizzle-orm'
import {
  hashToken,
  toDatabasePrincipal,
  type DatabasePrincipal,
} from '../domain/auth.ts'
import type { Database } from './client.ts'
import { authTokens } from './schema/index.ts'

/**
 * Creates an asynchronous bearer-token verifier backed by `auth_tokens`.
 *
 * Only the SHA-256 hash of the presented token is queried; raw tokens are never
 * stored or logged. Revoked, expired, missing and malformed rows return null,
 * and the returned principal is validated to carry a canonical UUID user id.
 */
export function createDatabaseTokenVerifier(db: Database, now: () => number = Date.now) {
  return async (raw: string): Promise<DatabasePrincipal | null> => {
    if (typeof raw !== 'string' || raw.length === 0) return null

    const [row] = await db
      .select({
        userId: authTokens.userId,
        expiresAt: authTokens.expiresAt,
        revokedAt: authTokens.revokedAt,
      })
      .from(authTokens)
      .where(eq(authTokens.tokenHash, hashToken(raw)))
      .limit(1)

    if (!row || row.revokedAt !== null) return null
    const currentMs = now()
    if (!(row.expiresAt.getTime() > currentMs)) return null

    return toDatabasePrincipal(
      {
        userId: row.userId,
        expiresAt: Math.floor(row.expiresAt.getTime() / 1000),
      },
      currentMs,
    )
  }
}
