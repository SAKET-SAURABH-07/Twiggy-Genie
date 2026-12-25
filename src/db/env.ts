import * as z from 'zod'

const databaseUrlSchema = z
  .string()
  .min(1)
  .refine((value) => {
    try {
      const url = new URL(value)
      return (
        (url.protocol === 'postgres:' || url.protocol === 'postgresql:') &&
        url.hostname.length > 0 &&
        url.pathname.length > 1
      )
    } catch {
      return false
    }
  }, 'Must be a postgres:// or postgresql:// URL with a host and database name')

/** Validates a PostgreSQL URL without ever echoing its value (it may contain credentials). */
export function requireDatabaseUrl(
  raw: string | undefined,
  variableName = 'DATABASE_URL',
): string {
  if (raw === undefined || raw.trim() === '') {
    throw new Error(`Missing required environment variable: ${variableName}`)
  }
  const parsed = databaseUrlSchema.safeParse(raw.trim())
  if (!parsed.success) {
    throw new Error(
      `Invalid ${variableName}: expected a postgres:// or postgresql:// URL with a host and database name`,
    )
  }
  return parsed.data
}

export type DatabaseEnv = { databaseUrl: string }

/**
 * Database configuration is loaded only by database scripts and integration
 * tests, so the Phase 0 MCP server still starts without a database.
 */
export function loadDatabaseEnv(source: NodeJS.ProcessEnv = process.env): DatabaseEnv {
  return { databaseUrl: requireDatabaseUrl(source['DATABASE_URL']) }
}
