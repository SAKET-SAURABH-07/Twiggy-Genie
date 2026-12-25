import { sql } from 'drizzle-orm'
import { check, index, integer, pgTable, text, timestamp, uniqueIndex, uuid, varchar } from 'drizzle-orm/pg-core'
import { users } from './auth.ts'
import { dishes, restaurants } from './catalogue.ts'
import { orders } from './commerce.ts'

/**
 * A group order is a shared link to one customer's cart. The cart, the order, the diet and allergen
 * rules and the final "yes" stay with that customer (the host); friends can only add dishes.
 */
export const groupOrders = pgTable(
  'group_orders',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    // Random 128-bit code in the shared link. Kept readable because the host must be able to copy the
    // link again; all it allows is adding dishes to a cart the host still has to approve.
    code: varchar('code', { length: 32 }).notNull().unique('group_orders_code_unique'),
    hostUserId: uuid('host_user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
    restaurantId: varchar('restaurant_id', { length: 32 }).notNull().references(() => restaurants.id, { onDelete: 'restrict' }),
    orderId: uuid('order_id').references(() => orders.id, { onDelete: 'set null' }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    closedAt: timestamp('closed_at', { withTimezone: true }),
  },
  (t) => [
    uniqueIndex('group_orders_one_open_per_host_idx').on(t.hostUserId).where(sql`${t.closedAt} IS NULL`),
  ],
)

export const groupMembers = pgTable(
  'group_members',
  {
    // Random and only ever given to the friend who joined, so it also proves who is editing.
    id: uuid('id').primaryKey().defaultRandom(),
    groupId: uuid('group_id').notNull().references(() => groupOrders.id, { onDelete: 'cascade' }),
    name: text('name').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    check('group_members_name_check', sql`char_length(btrim(${t.name})) BETWEEN 1 AND 40`),
    index('group_members_group_id_idx').on(t.groupId),
  ],
)

export const groupItems = pgTable(
  'group_items',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    groupId: uuid('group_id').notNull().references(() => groupOrders.id, { onDelete: 'cascade' }),
    memberId: uuid('member_id').notNull().references(() => groupMembers.id, { onDelete: 'cascade' }),
    dishId: varchar('dish_id', { length: 32 }).notNull().references(() => dishes.id, { onDelete: 'cascade' }),
    quantity: integer('quantity').notNull(),
  },
  (t) => [
    check('group_items_quantity_check', sql`${t.quantity} > 0`),
    uniqueIndex('group_items_member_dish_unique').on(t.memberId, t.dishId),
    index('group_items_group_id_idx').on(t.groupId),
  ],
)
