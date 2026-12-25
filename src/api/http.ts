import type { Context } from 'hono'
import type * as z from 'zod'
import type { DatabasePrincipal, TokenVerifier } from '../domain/auth.ts'
import { AppError, errorBody, invalidInput, toTransientError } from '../domain/errors.ts'
import { authenticateDatabaseBearer, extractBearerToken } from './auth.ts'

export { extractBearerToken }

export async function parseJsonBody<T>(c: Context, schema: z.ZodType<T>): Promise<T> {
  let raw: unknown
  try {
    raw = await c.req.json()
  } catch {
    throw invalidInput('Request body must be valid JSON.')
  }
  const parsed = schema.safeParse(raw)
  if (!parsed.success) {
    const details = parsed.error.issues.map((issue) => ({
      path: issue.path.join('.'),
      message: issue.message,
    }))
    throw invalidInput('The request body is invalid.', details)
  }
  return parsed.data
}

export async function requireDbPrincipal(
  c: Context,
  verify: TokenVerifier,
): Promise<DatabasePrincipal | Response> {
  const result = await authenticateDatabaseBearer(c.req.header('authorization'), verify)
  if (!result.ok) {
    if (result.status === 401) {
      c.header('WWW-Authenticate', result.wwwAuthenticate)
    }
    return c.json(
      { error: { code: result.code, message: result.message } },
      result.status,
    )
  }
  return result.principal
}

export async function runRoute(c: Context, fn: () => Promise<Response>): Promise<Response> {
  try {
    return await fn()
  } catch (error) {
    const known = error instanceof AppError ? error : toTransientError(error)
    if (known) {
      if (known.status === 429 || known.status === 503) c.header('Retry-After', String(known.retryAfterSeconds ?? 2))
      return c.json(errorBody(known), known.status as 400 | 401 | 403 | 404 | 409 | 422 | 429 | 500 | 503)
    }
    console.error('Unhandled API error:', error instanceof Error ? error.message : 'unknown error')
    return c.json(
      { error: { code: 'INTERNAL_ERROR', message: 'An unexpected error occurred.' } },
      500,
    )
  }
}

export function serviceUnavailableResponse(c: Context): Response {
  return c.json(
    {
      error: {
        code: 'DATABASE_UNAVAILABLE',
        message: 'Database-backed routes are not configured on this server.',
      },
    },
    503,
  )
}
