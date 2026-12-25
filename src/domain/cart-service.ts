import { notifyUser } from './live-events.ts'
import { and, eq, sql } from 'drizzle-orm'
import type { Database } from '../db/client.ts'
import { cartItems, carts, dishes, restaurants, userProfiles } from '../db/schema/index.ts'
import {
  assertAllergyNamed, assertDishFits, restrictionNotice, rulesFor, type RequestedRules, type RestrictionNotice,
} from './chat-restrictions.ts'
import { conflict, notFound, unprocessable } from './errors.ts'
import {
  isDishAllowedByDiet,
  isDishSafeByAllergens,
  normalizeCity,
  resolveRestrictions,
  type DietaryPreference,
  type Restrictions,
} from './guardrails.ts'
import { DELIVERY_FEE_PAISE, formatPaise, parseMoneyToPaise } from './money.ts'
import {
  deliveryOriginFor,
  getOrderableRestaurantRow,
  toRestaurantDto,
  type RestaurantDto,
} from './catalogue-service.ts'
import { requireProfileRow } from './profile-service.ts'

export const MAX_ITEM_QUANTITY = 50

export type CartItemDto = {
  dishId: string
  name: string
  quantity: number
  unitPrice: string
  unitPricePaise: number
  lineTotalPaise: number
  lineTotal: string
  vegType: string
  jainFriendly: boolean
  spiceLevel: number
  allergens: string[]
  eligible: boolean
  ineligibilityReason: string | null
}

export type CartDto = {
  cart: { id: string; restaurantId: string; status: string; version: number } | null
  restaurant: RestaurantDto | null
  restaurantOrderable: boolean
  items: CartItemDto[]
  subtotalPaise: number
  deliveryFeePaise: number
  totalPaise: number
  subtotal: string
  deliveryFee: string
  total: string
  /** Present only when something the customer said cannot be checked. */
  restrictionNotice?: RestrictionNotice
}

function assertQuantity(quantity: number) {
  if (!Number.isInteger(quantity) || quantity < 1 || quantity > MAX_ITEM_QUANTITY) {
    throw unprocessable('INVALID_QUANTITY', `Quantity must be an integer between 1 and ${MAX_ITEM_QUANTITY}.`)
  }
}

function ineligibilityReason(
  dish: { vegType: string; jainFriendly: boolean; allergens: unknown },
  restrictions: Restrictions,
): string | null {
  if (!isDishAllowedByDiet(dish as { vegType: string; jainFriendly: boolean; allergens: unknown }, restrictions.diet)) {
    return restrictions.diet === 'jain' ? 'DIET_JAIN' : 'DIET'
  }
  if (!isDishSafeByAllergens(dish as { vegType: string; jainFriendly: boolean; allergens: unknown }, restrictions.allergens)) {
    return 'ALLERGEN'
  }
  return null
}

export async function buildCartDto(
  db: Database,
  userId: string,
  now: Date,
): Promise<CartDto> {
  const profile = await requireProfileRow(db, userId)
  const { restrictions, chat } = await rulesFor(db, userId, profile)
  const notice = restrictionNotice(chat)
  const cartRows = await db
    .select()
    .from(carts)
    .where(and(eq(carts.userId, userId), eq(carts.status, 'ACTIVE')))
    .limit(1)
  const cart = cartRows[0]
  if (!cart) {
    return {
      cart: null,
      restaurant: null,
      restaurantOrderable: false,
      items: [],
      subtotalPaise: 0,
      deliveryFeePaise: 0,
      totalPaise: 0,
      subtotal: '0.00',
      deliveryFee: '0.00',
      total: '0.00',
      ...notice,
    }
  }

  const restaurantRows = await db.select().from(restaurants).where(eq(restaurants.id, cart.restaurantId)).limit(1)
  const restaurantRow = restaurantRows[0]
  const rows = await db
    .select({ item: cartItems, dish: dishes })
    .from(cartItems)
    .innerJoin(dishes, eq(cartItems.dishId, dishes.id))
    .where(eq(cartItems.cartId, cart.id))
    .orderBy(dishes.id)

  const slowestPrep = rows.length > 0 ? Math.max(...rows.map((row) => row.dish.prepMinutes)) : undefined
  const restaurant = restaurantRow
    ? toRestaurantDto(restaurantRow, now, deliveryOriginFor(profile), slowestPrep)
    : null
  const restaurantOrderable = restaurant?.isOrderable ?? false

  let subtotalPaise = 0
  const items: CartItemDto[] = []
  for (const row of rows) {
    const unitPricePaise = parseMoneyToPaise(row.dish.price)
    const lineTotalPaise = unitPricePaise * row.item.quantity
    if (!Number.isSafeInteger(lineTotalPaise)) {
      throw unprocessable('INVALID_QUANTITY', 'Cart total exceeds the supported range.')
    }
    subtotalPaise += lineTotalPaise
    const reason = ineligibilityReason(row.dish, restrictions)
    items.push({
      dishId: row.dish.id,
      name: row.dish.name,
      quantity: row.item.quantity,
      unitPrice: row.dish.price,
      unitPricePaise,
      lineTotalPaise,
      lineTotal: formatPaise(lineTotalPaise),
      vegType: row.dish.vegType,
      jainFriendly: row.dish.jainFriendly,
      spiceLevel: row.dish.spiceLevel,
      allergens: row.dish.allergens,
      eligible: reason === null,
      ineligibilityReason: reason,
    })
  }

  const deliveryFeePaise = items.length > 0 ? DELIVERY_FEE_PAISE : 0
  const totalPaise = subtotalPaise + deliveryFeePaise
  return {
    cart: {
      id: cart.id,
      restaurantId: cart.restaurantId,
      status: cart.status,
      version: cart.version,
    },
    restaurant,
    restaurantOrderable,
    items,
    subtotalPaise,
    deliveryFeePaise,
    totalPaise,
    subtotal: formatPaise(subtotalPaise),
    deliveryFee: formatPaise(deliveryFeePaise),
    total: formatPaise(totalPaise),
    ...notice,
  }
}

export async function getCart(db: Database, userId: string, clock: () => Date): Promise<CartDto> {
  return await buildCartDto(db, userId, clock())
}

export async function addItem(
  db: Database,
  userId: string,
  /** `restaurantId` may be omitted: a dish belongs to exactly one restaurant. */
  input: { restaurantId?: string; dishId: string; quantity: number } & RequestedRules,
  clock: () => Date,
): Promise<CartDto> {
  assertQuantity(input.quantity)
  const now = clock()
  const updated = await db.transaction(async (tx) => {
    // Lock order: profile -> cart -> cart_items. Matches checkout.
    const profileRows = await tx
      .select()
      .from(userProfiles)
      .where(eq(userProfiles.userId, userId))
      .for('share')
    const profile = profileRows[0]
    if (!profile) throw unprocessable('PROFILE_REQUIRED', 'A complete user profile is required.')
    const restrictions: Restrictions = resolveRestrictions({
      dietaryPreference: profile.dietaryPreference,
      allergens: profile.allergens,
    })

    const dishRows = await tx.select().from(dishes).where(eq(dishes.id, input.dishId)).limit(1)
    const dish = dishRows[0]
    const restaurantId = input.restaurantId ?? dish?.restaurantId
    if (restaurantId === undefined) throw notFound('DISH_NOT_FOUND', 'Dish not found.')
    const restaurant = await getOrderableRestaurantRow(tx as unknown as Database, restaurantId, now)
    const profileCity = normalizeCity(profile.city)
    const restaurantCity = normalizeCity(restaurant.city)
    if (!profileCity || !restaurantCity || profileCity !== restaurantCity) {
      throw unprocessable('CITY_MISMATCH', 'This restaurant does not deliver to your saved city.')
    }
    if (!dish || dish.restaurantId !== restaurant.id) {
      throw notFound('DISH_NOT_FOUND', 'Dish not found for this restaurant.')
    }
    if (!isDishAllowedByDiet(dish, restrictions.diet as DietaryPreference)) {
      throw unprocessable('DIETARY_VIOLATION', 'This dish is not compatible with the saved dietary preference.')
    }
    if (!isDishSafeByAllergens(dish, restrictions.allergens)) {
      throw unprocessable('ALLERGEN_VIOLATION', 'This dish conflicts with a saved allergen.')
    }
    const rules = await rulesFor(tx as unknown as Database, userId, profile, input)
    assertDishFits(dish, rules.restrictions)
    assertAllergyNamed(rules.chat)

    // Race-safe active cart creation: ON CONFLICT DO NOTHING on the partial
    // unique index `carts_one_active_per_user_idx`, then lock the winning row.
    await tx.execute(sql`
      INSERT INTO carts (user_id, restaurant_id, status, version)
      VALUES (${userId}::uuid, ${restaurant.id}, 'ACTIVE', 0)
      ON CONFLICT (user_id) WHERE status = 'ACTIVE' DO NOTHING
    `)
    const cartRows = await tx
      .select()
      .from(carts)
      .where(and(eq(carts.userId, userId), eq(carts.status, 'ACTIVE')))
      .for('update')
    const cart = cartRows[0]
    if (!cart) throw new Error('Active cart missing after upsert')
    if (cart.restaurantId !== restaurant.id) {
      const remaining = await tx
        .select({ id: cartItems.id })
        .from(cartItems)
        .where(eq(cartItems.cartId, cart.id))
        .limit(1)
      if (remaining.length > 0) {
        throw conflict(
          'CART_RESTAURANT_MISMATCH',
          'The active cart belongs to another restaurant. Clear the cart before switching restaurants.',
        )
      }
      // Empty ACTIVE cart (e.g., legacy row): safely repoint to the new restaurant.
      // DB trigger `carts_bump_version_on_change` enforces emptiness and bumps version.
      await tx
        .update(carts)
        .set({ restaurantId: restaurant.id })
        .where(eq(carts.id, cart.id))
    }

    const existingRows = await tx
      .select()
      .from(cartItems)
      .where(and(eq(cartItems.cartId, cart.id), eq(cartItems.dishId, input.dishId)))
      .limit(1)
    const existing = existingRows[0]
    if (existing) {
      const nextQuantity = existing.quantity + input.quantity
      if (nextQuantity > MAX_ITEM_QUANTITY) {
        throw unprocessable('INVALID_QUANTITY', `Quantity must not exceed ${MAX_ITEM_QUANTITY}.`)
      }
      await tx
        .update(cartItems)
        .set({ quantity: nextQuantity, updatedAt: new Date() })
        .where(and(eq(cartItems.id, existing.id), eq(cartItems.cartId, cart.id)))
    } else {
      await tx.insert(cartItems).values({
        cartId: cart.id,
        dishId: input.dishId,
        quantity: input.quantity,
      })
    }
    return await buildCartDto(tx as unknown as Database, userId, now)
  })
  notifyUser(userId)
  return updated
}

export async function updateItem(
  db: Database,
  userId: string,
  dishId: string,
  quantity: number,
  clock: () => Date,
  requested: RequestedRules = {},
): Promise<CartDto> {
  assertQuantity(quantity)
  const now = clock()
  const updated = await db.transaction(async (tx) => {
    const profileRows = await tx
      .select()
      .from(userProfiles)
      .where(eq(userProfiles.userId, userId))
      .for('share')
    const profile = profileRows[0]
    if (!profile) throw unprocessable('PROFILE_REQUIRED', 'A complete user profile is required.')
    const restrictions = resolveRestrictions({
      dietaryPreference: profile.dietaryPreference,
      allergens: profile.allergens,
    })
    const cartRows = await tx
      .select()
      .from(carts)
      .where(and(eq(carts.userId, userId), eq(carts.status, 'ACTIVE')))
      .for('update')
    const cart = cartRows[0]
    if (!cart) throw notFound('CART_NOT_FOUND', 'No active cart exists.')
    const itemRows = await tx
      .select({ item: cartItems, dish: dishes })
      .from(cartItems)
      .innerJoin(dishes, eq(cartItems.dishId, dishes.id))
      .where(and(eq(cartItems.cartId, cart.id), eq(cartItems.dishId, dishId)))
      .limit(1)
    const row = itemRows[0]
    if (!row) throw notFound('CART_ITEM_NOT_FOUND', 'Cart item not found.')
    // Taking some out is always allowed. What is left is still checked before any order.
    const raising = quantity > row.item.quantity
    if (raising && !isDishAllowedByDiet(row.dish, restrictions.diet)) {
      throw unprocessable('DIETARY_VIOLATION', 'This dish is not compatible with the saved dietary preference.')
    }
    if (raising && !isDishSafeByAllergens(row.dish, restrictions.allergens)) {
      throw unprocessable('ALLERGEN_VIOLATION', 'This dish conflicts with a saved allergen.')
    }
    const rules = await rulesFor(tx as unknown as Database, userId, profile, requested)
    if (raising || requested.diet !== undefined || requested.allergens !== undefined) assertDishFits(row.dish, rules.restrictions)
    if (raising) assertAllergyNamed(rules.chat)
    await tx
      .update(cartItems)
      .set({ quantity, updatedAt: new Date() })
      .where(and(eq(cartItems.id, row.item.id), eq(cartItems.cartId, cart.id)))
    return await buildCartDto(tx as unknown as Database, userId, now)
  })
  notifyUser(userId)
  return updated
}

export async function removeItem(
  db: Database,
  userId: string,
  dishId: string,
  clock: () => Date,
): Promise<CartDto> {
  const now = clock()
  const updated = await db.transaction(async (tx) => {
    const cartRows = await tx
      .select()
      .from(carts)
      .where(and(eq(carts.userId, userId), eq(carts.status, 'ACTIVE')))
      .for('update')
    const cart = cartRows[0]
    if (!cart) throw notFound('CART_NOT_FOUND', 'No active cart exists.')
    const deleted = await tx
      .delete(cartItems)
      .where(and(eq(cartItems.cartId, cart.id), eq(cartItems.dishId, dishId)))
      .returning({ id: cartItems.id })
    if (deleted.length === 0) throw notFound('CART_ITEM_NOT_FOUND', 'Cart item not found.')
    const remaining = await tx
      .select({ id: cartItems.id })
      .from(cartItems)
      .where(eq(cartItems.cartId, cart.id))
      .limit(1)
    if (remaining.length === 0) {
      // Mark empty cart ABANDONED so the user can switch restaurants cleanly.
      await tx
        .update(carts)
        .set({ status: 'ABANDONED' })
        .where(eq(carts.id, cart.id))
    }
    return await buildCartDto(tx as unknown as Database, userId, now)
  })
  notifyUser(userId)
  return updated
}

export async function clearCart(
  db: Database,
  userId: string,
  clock: () => Date,
): Promise<CartDto> {
  const now = clock()
  const updated = await db.transaction(async (tx) => {
    const cartRows = await tx
      .select()
      .from(carts)
      .where(and(eq(carts.userId, userId), eq(carts.status, 'ACTIVE')))
      .for('update')
    const cart = cartRows[0]
    if (cart) {
      await tx.delete(cartItems).where(eq(cartItems.cartId, cart.id))
      // Mark cleared cart ABANDONED so adding items from another restaurant works
      // and any unconsumed confirmations for the old cart are invalidated.
      await tx
        .update(carts)
        .set({ status: 'ABANDONED' })
        .where(eq(carts.id, cart.id))
    }
    return await buildCartDto(tx as unknown as Database, userId, now)
  })
  notifyUser(userId)
  return updated
}

