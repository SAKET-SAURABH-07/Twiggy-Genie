import {
  DatabaseIdentityError,
  isValidPrincipal,
  requireDatabasePrincipal,
  type DatabasePrincipal,
  type TokenVerifier,
} from '../domain/auth.ts'

export type DatabaseAuthResult =
  | { ok: true; principal: DatabasePrincipal }
  | { ok: false; status: 401; code: 'UNAUTHENTICATED'; message: string; wwwAuthenticate: 'Bearer' }
  | { ok: false; status: 403; code: 'INVALID_DATABASE_IDENTITY'; message: string }

const BEARER_PATTERN = /^Bearer ([A-Za-z0-9._~+/-]+=*)$/i

export function extractBearerToken(authorizationHeader: string | undefined): string | null {
  return BEARER_PATTERN.exec(authorizationHeader ?? '')?.[1] ?? null
}

/**
 * Authenticates a REST bearer token for database-backed operations.
 *
 * The verifier is always awaited, and results are resolved to a canonical UUID
 * principal before any PostgreSQL query. Phase 0 static identities (for example
 * `phase0-alice`) fail with a controlled 403 instead of reaching a UUID column
 * and producing a database 500. This function never echoes credentials/ids.
 */
export async function authenticateDatabaseBearer(
  authorizationHeader: string | undefined,
  verify: TokenVerifier,
  nowMs: number = Date.now(),
): Promise<DatabaseAuthResult> {
  const token = extractBearerToken(authorizationHeader)
  if (!token) {
    return {
      ok: false,
      status: 401,
      code: 'UNAUTHENTICATED',
      message: 'A valid bearer token is required.',
      wwwAuthenticate: 'Bearer',
    }
  }

  let resolved: unknown
  try {
    resolved = await verify(token)
  } catch {
    resolved = null
  }
  if (!isValidPrincipal(resolved, nowMs)) {
    return {
      ok: false,
      status: 401,
      code: 'UNAUTHENTICATED',
      message: 'A valid bearer token is required.',
      wwwAuthenticate: 'Bearer',
    }
  }

  try {
    return { ok: true, principal: requireDatabasePrincipal(resolved, nowMs) }
  } catch (error) {
    if (!(error instanceof DatabaseIdentityError)) throw error
    return {
      ok: false,
      status: 403,
      code: 'INVALID_DATABASE_IDENTITY',
      message: 'A database-backed user identity is required for this operation.',
    }
  }
}
