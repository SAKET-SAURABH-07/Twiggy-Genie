import { sql } from 'drizzle-orm'
import {
  bigint,
  check,
  index,
  integer,
  jsonb,
  numeric,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
  uuid,
  varchar,
} from 'drizzle-orm/pg-core'
import { users } from './auth.ts'
import { dishes, restaurants } from './catalogue.ts'
import { cartStatus, orderActor, orderStatus } from './enums.ts'

const timestamps = () => ({
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
})

export const carts = pgTable(
  'carts',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    restaurantId: varchar('restaurant_id', { length: 32 })
      .notNull()
      .references(() => restaurants.id, { onDelete: 'restrict' }),
    status: cartStatus('status').notNull().default('ACTIVE'),
    // Bumped by triggers on every cart item insert/update/delete and on cart
    // restaurant/status changes; quoted in order confirmations so a stale
    // preview cannot be confirmed.
    version: integer('version').notNull().default(0),
    ...timestamps(),
  },
  (t) => [
    check('carts_version_check', sql`${t.version} >= 0`),
    uniqueIndex('carts_one_active_per_user_idx')
      .on(t.userId)
      .where(sql`${t.status} = 'ACTIVE'`),
    index('carts_user_id_idx').on(t.userId),
    index('carts_restaurant_id_idx').on(t.restaurantId),
  ],
)

export const cartItems = pgTable(
  'cart_items',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    cartId: uuid('cart_id')
      .notNull()
      .references(() => carts.id, { onDelete: 'cascade' }),
    dishId: varchar('dish_id', { length: 32 })
      .notNull()
      .references(() => dishes.id, { onDelete: 'cascade' }),
    quantity: integer('quantity').notNull().default(1),
    ...timestamps(),
  },
  (t) => [
    check('cart_items_quantity_check', sql`${t.quantity} > 0`),
    uniqueIndex('cart_items_cart_id_dish_id_unique').on(t.cartId, t.dishId),
    index('cart_items_dish_id_idx').on(t.dishId),
  ],
)

/**
 * Order status transitions (also enforced by the `orders_guard_status` trigger):
 * PLACED -> ACCEPTED -> PREPARING -> OUT_FOR_DELIVERY -> DELIVERED.
 * Cancellation is allowed only from PLACED or ACCEPTED (before preparation starts).
 */
export const orders = pgTable(
  'orders',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'restrict' }),
    restaurantId: varchar('restaurant_id', { length: 32 })
      .notNull()
      .references(() => restaurants.id, { onDelete: 'restrict' }),
    status: orderStatus('status').notNull().default('PLACED'),
    subtotal: numeric('subtotal', { precision: 10, scale: 2 }).notNull(),
    deliveryFee: numeric('delivery_fee', { precision: 10, scale: 2 }).notNull().default('0.00'),
    total: numeric('total', { precision: 10, scale: 2 }).notNull(),
    deliveryAddress: text('delivery_address').notNull(),
    deliveryCity: text('delivery_city').notNull(),
    deliveryInstructions: text('delivery_instructions'),
    // ETA approved by the customer (prep + travel). Null for orders created before 0006.
    etaMinutes: integer('eta_minutes'),
    // Optional client-supplied retry key; unique per user when present.
    idempotencyKey: text('idempotency_key'),
    cancelledAt: timestamp('cancelled_at', { withTimezone: true }),
    cancellationReason: text('cancellation_reason'),
    ...timestamps(),
  },
  (t) => [
    check('orders_subtotal_check', sql`${t.subtotal} >= 0`),
    check('orders_delivery_fee_check', sql`${t.deliveryFee} >= 0`),
    check('orders_total_check', sql`${t.total} >= 0`),
    check('orders_total_matches_subtotal_check', sql`${t.total} = ${t.subtotal} + ${t.deliveryFee}`),
    check('orders_eta_minutes_check', sql`${t.etaMinutes} IS NULL OR ${t.etaMinutes} >= 0`),
    check('orders_delivery_address_not_blank_check', sql`length(btrim(${t.deliveryAddress})) > 0`),
    check('orders_delivery_city_not_blank_check', sql`length(btrim(${t.deliveryCity})) > 0`),
    check(
      'orders_idempotency_key_check',
      sql`${t.idempotencyKey} IS NULL OR (length(btrim(${t.idempotencyKey})) > 0 AND char_length(${t.idempotencyKey}) <= 255)`,
    ),
    check(
      'orders_cancellation_check',
      sql`(${t.status} = 'CANCELLED' AND ${t.cancelledAt} IS NOT NULL AND ${t.cancellationReason} IS NOT NULL AND length(btrim(${t.cancellationReason})) > 0) OR (${t.status} <> 'CANCELLED' AND ${t.cancelledAt} IS NULL AND ${t.cancellationReason} IS NULL)`,
    ),
    uniqueIndex('orders_user_id_idempotency_key_unique')
      .on(t.userId, t.idempotencyKey)
      .where(sql`${t.idempotencyKey} IS NOT NULL`),
    index('orders_user_id_idx').on(t.userId),
    index('orders_restaurant_id_idx').on(t.restaurantId),
    index('orders_status_idx').on(t.status),
    index('orders_user_id_created_at_idx').on(t.userId, t.createdAt),
  ],
)

export const orderItems = pgTable(
  'order_items',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    orderId: uuid('order_id')
      .notNull()
      .references(() => orders.id, { onDelete: 'cascade' }),
    // Nullable so a deleted dish never destroys historical orders; name/price are snapshots.
    dishId: varchar('dish_id', { length: 32 }).references(() => dishes.id, { onDelete: 'set null' }),
    dishName: text('dish_name').notNull(),
    unitPrice: numeric('unit_price', { precision: 10, scale: 2 }).notNull(),
    quantity: integer('quantity').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    check('order_items_dish_name_not_blank_check', sql`length(btrim(${t.dishName})) > 0`),
    check('order_items_unit_price_check', sql`${t.unitPrice} >= 0`),
    check('order_items_quantity_check', sql`${t.quantity} > 0`),
    index('order_items_order_id_idx').on(t.orderId),
    index('order_items_dish_id_idx').on(t.dishId),
  ],
)

/** Append-only audit trail of order status changes (enforced by `order_status_history_guard`). */
export const orderStatusHistory = pgTable(
  'order_status_history',
  {
    id: bigint('id', { mode: 'number' }).primaryKey().generatedAlwaysAsIdentity(),
    orderId: uuid('order_id')
      .notNull()
      .references(() => orders.id, { onDelete: 'cascade' }),
    fromStatus: orderStatus('from_status'),
    toStatus: orderStatus('to_status').notNull(),
    changedBy: orderActor('changed_by').notNull(),
    note: text('note'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    check(
      'order_status_history_transition_check',
      sql`(${t.fromStatus} IS NULL AND ${t.toStatus} = 'PLACED') OR (${t.fromStatus} = 'PLACED' AND ${t.toStatus} IN ('ACCEPTED', 'CANCELLED')) OR (${t.fromStatus} = 'ACCEPTED' AND ${t.toStatus} IN ('PREPARING', 'CANCELLED')) OR (${t.fromStatus} = 'PREPARING' AND ${t.toStatus} = 'OUT_FOR_DELIVERY') OR (${t.fromStatus} = 'OUT_FOR_DELIVERY' AND ${t.toStatus} = 'DELIVERED')`,
    ),
    uniqueIndex('order_status_history_order_id_to_status_unique').on(t.orderId, t.toStatus),
    index('order_status_history_order_id_created_at_idx').on(t.orderId, t.createdAt),
  ],
)

/**
 * One-time order confirmation bound to a user, cart and cart version.
 *
 * Consumption must be a single conditional update that locks the cart row and
 * verifies ownership, freshness, active status and that the order belongs to the
 * user and restaurant; see the recipe in `docs/database.md`. It returns the
 * confirmation id only when all of those hold. Zero rows means none did.
 * The `order_confirmations_guard` trigger creates confirmations unconsumed,
 * rejects consumption after expiry or away from `now()`, and makes consumption
 * immutable.
 */
export const orderConfirmations = pgTable(
  'order_confirmations',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    cartId: uuid('cart_id')
      .notNull()
      .references(() => carts.id, { onDelete: 'cascade' }),
    cartVersion: integer('cart_version').notNull(),
    previewSnapshot: jsonb('preview_snapshot').notNull(),
    snapshotHash: varchar('snapshot_hash', { length: 64 }),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    consumedAt: timestamp('consumed_at', { withTimezone: true }),
    // One confirmation can authorize at most one order.
    orderId: uuid('order_id')
      .unique('order_confirmations_order_id_unique')
      .references(() => orders.id, { onDelete: 'restrict' }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    check('order_confirmations_cart_version_check', sql`${t.cartVersion} >= 0`),
    check('order_confirmations_preview_snapshot_check', sql`jsonb_typeof(${t.previewSnapshot}) = 'object'`),
    check('order_confirmations_expiry_check', sql`${t.expiresAt} > ${t.createdAt}`),
    check(
      'order_confirmations_consumption_check',
      sql`(${t.consumedAt} IS NULL AND ${t.orderId} IS NULL) OR (${t.consumedAt} IS NOT NULL AND ${t.orderId} IS NOT NULL AND ${t.consumedAt} <= ${t.expiresAt})`,
    ),
    index('order_confirmations_user_id_idx').on(t.userId),
    index('order_confirmations_cart_id_idx').on(t.cartId),
    index('order_confirmations_expires_at_idx').on(t.expiresAt),
  ],
)

/**
 * Database-backed approval records for order confirmations.
 *
 * Each approval is bound to a user, a confirmation and an exact snapshot hash.
 * NORMAL approvals are required for every order; HIGH_VALUE approvals are
 * required only when the total exceeds ₹2,000 (200000 paise). Approvals are
 * immutable and single-use (one NORMAL and one HIGH_VALUE per confirmation).
 */
export const orderConfirmationApprovals = pgTable(
  'order_confirmation_approvals',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    confirmationId: uuid('confirmation_id')
      .notNull()
      .references(() => orderConfirmations.id, { onDelete: 'cascade' }),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    kind: text('kind').notNull(),
    snapshotHash: text('snapshot_hash').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    check(
      'order_confirmation_approvals_kind_check',
      sql`${t.kind} IN ('NORMAL', 'HIGH_VALUE')`,
    ),
    check(
      'order_confirmation_approvals_snapshot_hash_check',
      sql`${t.snapshotHash} ~ '^[0-9a-f]{64}$'`,
    ),
    // One approval of each kind per confirmation.
    uniqueIndex('order_confirmation_approvals_confirmation_kind_unique').on(
      t.confirmationId,
      t.kind,
    ),
    index('order_confirmation_approvals_confirmation_id_idx').on(t.confirmationId),
    index('order_confirmation_approvals_user_id_idx').on(t.userId),
  ],
)
