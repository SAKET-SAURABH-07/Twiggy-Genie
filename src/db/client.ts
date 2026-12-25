import pg from 'pg'
import { drizzle, type NodePgDatabase } from 'drizzle-orm/node-postgres'
import * as schema from './schema/index.ts'

const { Pool } = pg

export type Database = NodePgDatabase<typeof schema>
export type DatabaseTransaction = Parameters<Parameters<Database['transaction']>[0]>[0]

export type DatabaseOptions = {
  max?: number
  connectionTimeoutMs?: number
  idleTimeoutMs?: number
  statementTimeoutMs?: number
  lockTimeoutMs?: number
  idleInTransactionTimeoutMs?: number
  applicationName?: string
  onPoolError?: (error: Error) => void
}

/** Creates a pg pool with timeouts and an error handler that never crashes the process. */
export function createPool(databaseUrl: string, options: DatabaseOptions = {}) {
  const pool = new Pool({
    connectionString: databaseUrl,
    max: options.max ?? 10,
    connectionTimeoutMillis: options.connectionTimeoutMs ?? 10_000,
    idleTimeoutMillis: options.idleTimeoutMs ?? 30_000,
    statement_timeout: options.statementTimeoutMs ?? 15_000,
    lock_timeout: options.lockTimeoutMs ?? 5_000,
    idle_in_transaction_session_timeout: options.idleInTransactionTimeoutMs ?? 15_000,
    application_name: options.applicationName ?? 'twiggy-genie',
  })
  // Idle clients can be dropped by the server (e.g. Neon scale-to-zero); a pool
  // 'error' listener is required or Node treats it as an unhandled exception.
  pool.on(
    'error',
    options.onPoolError ??
      ((error) => {
        console.error(`PostgreSQL pool error: ${error.message}`)
      }),
  )
  return pool
}

export function createDatabase(databaseUrl: string, options: DatabaseOptions = {}) {
  const pool = createPool(databaseUrl, options)
  const db: Database = drizzle(pool, { schema })
  let closed = false

  return {
    db,
    pool,
    /** Idempotent graceful shutdown. */
    async close() {
      if (closed) return
      closed = true
      await pool.end()
    },
  }
}

/** Runs `fn` with a connection and always closes the pool afterwards. */
export async function withDatabase<T>(
  databaseUrl: string,
  fn: (db: Database) => Promise<T>,
  options: DatabaseOptions = {},
): Promise<T> {
  const connection = createDatabase(databaseUrl, options)
  try {
    return await fn(connection.db)
  } finally {
    await connection.close()
  }
}
