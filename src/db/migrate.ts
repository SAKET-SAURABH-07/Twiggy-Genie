import { migrate } from 'drizzle-orm/node-postgres/migrator'
import { withDatabase } from './client.ts'
import { loadDatabaseEnv } from './env.ts'
import { describeDatabaseError } from './errors.ts'
import { MIGRATIONS_DIR } from './paths.ts'

async function main() {
  const { databaseUrl } = loadDatabaseEnv()
  await withDatabase(databaseUrl, async (db) => {
    await migrate(db, { migrationsFolder: MIGRATIONS_DIR })
  })
  console.log(`Migrations applied from ${MIGRATIONS_DIR}.`)
}

main().catch((error: unknown) => {
  console.error(`Migration failed: ${describeDatabaseError(error)}`)
  process.exitCode = 1
})
