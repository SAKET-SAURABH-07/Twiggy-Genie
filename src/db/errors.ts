/**
 * Formats an error for CLI output without dumping query parameters. Drizzle
 * wraps driver errors in DrizzleQueryError, so the PostgreSQL reason is on `cause`.
 */
export function describeDatabaseError(error: unknown): string {
  if (!(error instanceof Error)) return 'unknown error'
  const cause = (error as Error & { cause?: unknown }).cause
  if (cause instanceof Error) {
    const summary = error.message.split('\n')[0] ?? error.message
    return `${summary} (${cause.message})`
  }
  return error.message
}
