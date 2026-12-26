import { and, desc, eq, inArray, ne } from 'drizzle-orm'
import type { Database } from '../db/client.ts'
import { dishes, orderItems, orders, restaurants } from '../db/schema/index.ts'
import { rulesFor } from './chat-restrictions.ts'
import { isDishAllowedByDiet, isDishSafeByAllergens, normalizeCity } from './guardrails.ts'
import { isRestaurantOrderable } from './opening-hours.ts'
import { requireProfileRow } from './profile-service.ts'

export type UsualDto = {
  ordersConsidered: number
  restaurant: { id: string; name: string; cuisine: string; isOrderable: boolean; timesOrdered: number }
  /** Dishes most often ordered there that still fit the customer, with the quantity usually ordered. */
  dishes: Array<{ id: string; name: string; vegType: string; price: string; quantity: number; timesOrdered: number }>
  favouriteCuisine: string
  /** Average spice level (0 to 5) of what they have ordered. */
  typicalSpice: number
}

const mostCommon = <T>(values: T[]): T | undefined => {
  const counts = new Map<T, number>()
  for (const value of values) counts.set(value, (counts.get(value) ?? 0) + 1)
  return [...counts].sort((a, b) => b[1] - a[1])[0]?.[0]
}

/**
 * Works out "the usual" from the last 30 orders that were not cancelled. It is computed from real
 * orders on request, never guessed by the model or stored as an opinion about the customer. Dishes that
 * no longer fit the customer's diet or allergens, saved or said in chat, are left out.
 */
export async function getUsual(db: Database, userId: string, now: Date): Promise<UsualDto | null> {
  const profile = await requireProfileRow(db, userId)
  // Orders from a city they have left are no use: nothing there can be ordered now.
  const city = normalizeCity(profile.city)
  if (!city) return null
  const past = await db
    .select({ id: orders.id, restaurantId: orders.restaurantId })
    .from(orders)
    .innerJoin(restaurants, eq(orders.restaurantId, restaurants.id))
    .where(and(eq(orders.userId, userId), ne(orders.status, 'CANCELLED'), eq(restaurants.city, city)))
    .orderBy(desc(orders.createdAt))
    .limit(30)
  if (past.length === 0) return null
  // Newest first, so when two places tie the more recent one wins.
  const restaurantId = mostCommon(past.map((order) => order.restaurantId))!
  const [restaurant] = await db.select().from(restaurants).where(eq(restaurants.id, restaurantId)).limit(1)
  if (!restaurant) return null

  const lines = await db
    .select({ orderId: orderItems.orderId, quantity: orderItems.quantity, dish: dishes, cuisine: restaurants.cuisine })
    .from(orderItems)
    .innerJoin(dishes, eq(orderItems.dishId, dishes.id))
    .innerJoin(restaurants, eq(dishes.restaurantId, restaurants.id))
    .where(inArray(orderItems.orderId, past.map((order) => order.id)))
  const { restrictions } = await rulesFor(db, userId, profile)

  const byDish = new Map<string, { dish: typeof dishes.$inferSelect; quantities: number[] }>()
  for (const line of lines) {
    if (line.dish.restaurantId !== restaurantId) continue
    if (!isDishAllowedByDiet(line.dish, restrictions.diet) || !isDishSafeByAllergens(line.dish, restrictions.allergens)) continue
    const entry = byDish.get(line.dish.id) ?? { dish: line.dish, quantities: [] }
    entry.quantities.push(line.quantity)
    byDish.set(line.dish.id, entry)
  }
  const ranked = [...byDish.values()].sort((a, b) => b.quantities.length - a.quantities.length || a.dish.id.localeCompare(b.dish.id))
  // "The usual" is what they order most, not everything they have ever tried there.
  const top = ranked.filter((entry) => entry.quantities.length === ranked[0]!.quantities.length).slice(0, 3)
  const cuisineOf = new Map(lines.map((line) => [line.orderId, line.cuisine]))
  return {
    ordersConsidered: past.length,
    restaurant: {
      id: restaurant.id, name: restaurant.name, cuisine: restaurant.cuisine,
      isOrderable: isRestaurantOrderable({ isOpen: restaurant.isOpen, openHours: restaurant.openHours }, now),
      timesOrdered: past.filter((order) => order.restaurantId === restaurantId).length,
    },
    dishes: top.map(({ dish, quantities }) => ({
      id: dish.id, name: dish.name, vegType: dish.vegType, price: dish.price, quantity: mostCommon(quantities) ?? 1, timesOrdered: quantities.length,
    })),
    favouriteCuisine: mostCommon([...cuisineOf.values()]) ?? restaurant.cuisine,
    typicalSpice: lines.length === 0 ? 0 : Math.round((lines.reduce((sum, line) => sum + line.dish.spiceLevel, 0) / lines.length) * 10) / 10,
  }
}
