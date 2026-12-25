import { withDatabase } from './client.ts'
import { loadDataset } from './dataset.ts'
import { loadDatabaseEnv } from './env.ts'
import { describeDatabaseError } from './errors.ts'
import { countCatalogue, seedCatalogue } from './seed.ts'

async function main() {
  const { databaseUrl } = loadDatabaseEnv()
  // Validates the whole dataset before opening a connection or writing a row.
  const dataset = loadDataset()
  const result = await withDatabase(databaseUrl, async (db) => {
    const upserted = await seedCatalogue(db, dataset)
    const totals = await countCatalogue(db)
    return { upserted, totals }
  })
  console.log(
    `Seed complete: upserted ${result.upserted.restaurants} restaurants and ${result.upserted.dishes} dishes.`,
  )
  console.log(
    `Database totals: ${result.totals.restaurants} restaurants, ${result.totals.dishes} dishes.`,
  )
}

main().catch((error: unknown) => {
  console.error(`Seed failed: ${describeDatabaseError(error)}`)
  process.exitCode = 1
})
