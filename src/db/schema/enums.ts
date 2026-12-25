import { pgEnum } from 'drizzle-orm/pg-core'

/** User profile dietary preference (distinct from the dataset's dish `veg_type`). */
export const dietaryPreference = pgEnum('dietary_preference', ['veg', 'eggetarian', 'nonveg', 'jain'])

/** Original dataset values for `dishes.veg_type`. */
export const dishVegType = pgEnum('dish_veg_type', ['veg', 'egg', 'nonveg'])

/** Allergen vocabulary used by the dataset; also the default for dish allergens. */
export const allergen = pgEnum('allergen', ['gluten', 'tree_nut', 'peanut', 'soy', 'dairy', 'egg', 'shellfish'])

export const cartStatus = pgEnum('cart_status', ['ACTIVE', 'CONVERTED', 'ABANDONED'])

/** PLACED -> ACCEPTED -> PREPARING -> OUT_FOR_DELIVERY -> DELIVERED, or CANCELLED where allowed. */
export const orderStatus = pgEnum('order_status', [
  'PLACED',
  'ACCEPTED',
  'PREPARING',
  'OUT_FOR_DELIVERY',
  'DELIVERED',
  'CANCELLED',
])

export const orderActor = pgEnum('order_actor', ['customer', 'restaurant', 'system'])

export const messageRole = pgEnum('message_role', ['system', 'user', 'assistant', 'tool'])
