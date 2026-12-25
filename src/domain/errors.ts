export type ErrorBody = {
  error: {
    code: string
    message: string
    details?: unknown
  }
}

/**
 * Controlled application error. Routes map this to a safe JSON response; internal
 * database errors never reach clients.
 */
export class AppError extends Error {
  readonly status: number
  readonly code: string
  readonly details?: unknown
  /** Sent as a Retry-After header with 429 and 503 responses. */
  retryAfterSeconds?: number

  constructor(status: number, code: string, message: string, details?: unknown) {
    super(message)
    this.name = 'AppError'
    this.status = status
    this.code = code
    this.details = details
  }
}

export const badRequest = (code: string, message: string, details?: unknown) =>
  new AppError(400, code, message, details)

export const invalidInput = (message = 'The request is invalid.', details?: unknown) =>
  new AppError(400, 'INVALID_INPUT', message, details)

export const unauthenticated = (code = 'UNAUTHENTICATED', message = 'A valid bearer token is required.') =>
  new AppError(401, code, message)

export const forbidden = (code: string, message: string) => new AppError(403, code, message)

export const notFound = (code: string, message: string) => new AppError(404, code, message)

export const conflict = (code: string, message: string, details?: unknown) =>
  new AppError(409, code, message, details)

export const unprocessable = (code: string, message: string, details?: unknown) =>
  new AppError(422, code, message, details)

/** Walks an error and its causes looking for one of the given PostgreSQL SQLSTATE codes. */
function hasSqlState(error: unknown, codes: ReadonlySet<string>): boolean {
  let current: unknown = error
  for (let depth = 0; depth < 6 && current instanceof Error; depth++) {
    const code = (current as Error & { code?: unknown }).code
    if (typeof code === 'string' && codes.has(code)) return true
    current = (current as Error & { cause?: unknown }).cause
  }
  return false
}

const RETRYABLE_SQL_STATES: ReadonlySet<string> = new Set([
  '40001', // serialization_failure
  '40P01', // deadlock_detected
  '55P03', // lock_not_available (lock_timeout)
  '57014', // query_canceled (statement_timeout)
])
const UNAVAILABLE_SQL_STATES: ReadonlySet<string> = new Set([
  '08000', '08001', '08003', '08006', '53300', '57P01', '57P03', 'ECONNREFUSED', 'ECONNRESET', 'ETIMEDOUT', 'ENOTFOUND',
])

/**
 * Turns transient database conditions into a safe, retryable response. The transaction has
 * already rolled back, so retrying is always correct. Returns null for anything unexpected.
 */
export function toTransientError(error: unknown): AppError | null {
  if (hasSqlState(error, RETRYABLE_SQL_STATES)) {
    return new AppError(503, 'BUSY_TRY_AGAIN', 'This is busy right now and nothing was changed. Please try again.')
  }
  if (hasSqlState(error, UNAVAILABLE_SQL_STATES)) {
    return new AppError(503, 'DATABASE_UNAVAILABLE', 'The service is temporarily unavailable. Please try again shortly.')
  }
  return null
}

export function errorBody(error: AppError): ErrorBody {
  return {
    error: {
      code: error.code,
      message: error.message,
      ...(error.details !== undefined ? { details: error.details } : {}),
    },
  }
}

export function isUniqueViolation(error: unknown): boolean {
  let current: unknown = error
  for (let depth = 0; depth < 6 && current instanceof Error; depth++) {
    const code = (current as Error & { code?: unknown }).code
    if (code === '23505') return true
    current = (current as Error & { cause?: unknown }).cause
  }
  return false
}

export function isConstraintViolation(error: unknown): boolean {
  let current: unknown = error
  for (let depth = 0; depth < 6 && current instanceof Error; depth++) {
    const code = (current as Error & { code?: unknown }).code
    if (code === '23503' || code === '23514' || code === '23505') return true
    current = (current as Error & { cause?: unknown }).cause
  }
  return false
}
