import { count, sql } from 'drizzle-orm'
import type { Database, DatabaseTransaction } from './client.ts'
import type { Dataset } from './dataset.ts'
import { dishes, restaurants } from './schema/index.ts'

const BATCH_SIZE = 250

export type CatalogueCounts = { restaurants: number; dishes: number }

function chunk<T>(items: T[], size: number): T[][] {
  const chunks: T[][] = []
  for (let index = 0; index < items.length; index += size) {
    chunks.push(items.slice(index, index + size))
  }
  return chunks
}

async function upsertRestaurants(tx: DatabaseTransaction, rows: Dataset['restaurants']) {
  for (const batch of chunk(rows, BATCH_SIZE)) {
    await tx
      .insert(restaurants)
      .values(
        batch.map((row) => ({
          id: row.id,
          name: row.name,
          city: row.city,
          cuisine: row.cuisine,
          description: row.description,
          lat: row.lat,
          lng: row.lng,
          rating: row.rating.toFixed(1),
          openHours: row.open_hours,
          isOpen: row.is_open,
          priceBand: row.price_band,
        })),
      )
      .onConflictDoUpdate({
        target: restaurants.id,
        set: {
          name: sql`excluded.name`,
          city: sql`excluded.city`,
          cuisine: sql`excluded.cuisine`,
          description: sql`excluded.description`,
          lat: sql`excluded.lat`,
          lng: sql`excluded.lng`,
          rating: sql`excluded.rating`,
          openHours: sql`excluded.open_hours`,
          isOpen: sql`excluded.is_open`,
          priceBand: sql`excluded.price_band`,
          updatedAt: sql`now()`,
        },
      })
  }
}

async function upsertDishes(tx: DatabaseTransaction, rows: Dataset['dishes']) {
  for (const batch of chunk(rows, BATCH_SIZE)) {
    await tx
      .insert(dishes)
      .values(
        batch.map((row) => ({
          id: row.id,
          restaurantId: row.restaurant_id,
          name: row.name,
          vegType: row.veg_type,
          jainFriendly: row.jain_friendly,
          spiceLevel: row.spice_level,
          allergens: row.allergens,
          price: row.price.toFixed(2),
          prepMinutes: row.prep_minutes,
          rating: row.rating.toFixed(1),
        })),
      )
      .onConflictDoUpdate({
        target: dishes.id,
        set: {
          restaurantId: sql`excluded.restaurant_id`,
          name: sql`excluded.name`,
          vegType: sql`excluded.veg_type`,
          jainFriendly: sql`excluded.jain_friendly`,
          spiceLevel: sql`excluded.spice_level`,
          allergens: sql`excluded.allergens`,
          price: sql`excluded.price`,
          prepMinutes: sql`excluded.prep_minutes`,
          rating: sql`excluded.rating`,
          updatedAt: sql`now()`,
        },
      })
  }
}

/**
 * Idempotent catalogue seed: upserts all restaurants then all dishes in one
 * transaction. Existing rows with the same dataset ID are updated in place;
 * re-running produces the same rows without duplicates.
 */
export async function seedCatalogue(db: Database, dataset: Dataset): Promise<CatalogueCounts> {
  await db.transaction(async (tx) => {
    await upsertRestaurants(tx, dataset.restaurants)
    await upsertDishes(tx, dataset.dishes)
  })
  return { restaurants: dataset.restaurants.length, dishes: dataset.dishes.length }
}

export async function countCatalogue(db: Database): Promise<CatalogueCounts> {
  const [restaurantRow] = await db.select({ value: count() }).from(restaurants)
  const [dishRow] = await db.select({ value: count() }).from(dishes)
  return {
    restaurants: Number(restaurantRow?.value ?? 0),
    dishes: Number(dishRow?.value ?? 0),
  }
}
