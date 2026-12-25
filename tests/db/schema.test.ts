import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, test } from 'node:test'
import { getTableConfig, PgDialect, type PgTable } from 'drizzle-orm/pg-core'
import { MIGRATIONS_DIR } from '../../src/db/paths.ts'
import * as schema from '../../src/db/schema/index.ts'

const dialect = new PgDialect()
const sqlText = (value: unknown): string => {
  if (value === undefined || value === null) return ''
  return dialect.sqlToQuery(value as never).sql
}

const tables: Record<string, PgTable> = {
  users: schema.users,
  user_profiles: schema.userProfiles,
  auth_tokens: schema.authTokens,
  restaurants: schema.restaurants,
  dishes: schema.dishes,
  carts: schema.carts,
  cart_items: schema.cartItems,
  orders: schema.orders,
  order_items: schema.orderItems,
  order_status_history: schema.orderStatusHistory,
  order_confirmations: schema.orderConfirmations,
  order_confirmation_approvals: schema.orderConfirmationApprovals,
  conversations: schema.conversations,
  messages: schema.messages,
}

const configOf = (name: string) => getTableConfig(tables[name]!)
const columnNames = (name: string) => configOf(name).columns.map((column) => column.name)
const checkNames = (name: string) => configOf(name).checks.map((constraint) => constraint.name)
const indexOf = (name: string, indexName: string) => {
  const found = configOf(name).indexes.find((index) => index.config.name === indexName)
  assert.ok(found, `missing index ${indexName} on ${name}`)
  return found
}
const fkOnDelete = (name: string, fragment: string): string | undefined => {
  const found = configOf(name).foreignKeys.find((fk) => fk.getName().includes(fragment))
  assert.ok(found, `missing FK containing ${fragment} on ${name}`)
  return found.onDelete
}

describe('Drizzle schema metadata', () => {
  test('defines exactly the 14 expected tables', () => {
    const names = Object.values(tables).map((table) => getTableConfig(table).name).sort()
    assert.deepEqual(names, Object.keys(tables).sort())
    assert.equal(names.length, 14)
  })

  test('enum values match the required domains', () => {
    assert.deepEqual(schema.dietaryPreference.enumValues, ['veg', 'eggetarian', 'nonveg', 'jain'])
    assert.deepEqual(schema.dishVegType.enumValues, ['veg', 'egg', 'nonveg'])
    assert.deepEqual(schema.allergen.enumValues, [
      'gluten',
      'tree_nut',
      'peanut',
      'soy',
      'dairy',
      'egg',
      'shellfish',
    ])
    assert.deepEqual(schema.cartStatus.enumValues, ['ACTIVE', 'CONVERTED', 'ABANDONED'])
    assert.deepEqual(schema.orderStatus.enumValues, [
      'PLACED',
      'ACCEPTED',
      'PREPARING',
      'OUT_FOR_DELIVERY',
      'DELIVERED',
      'CANCELLED',
    ])
    assert.deepEqual(schema.messageRole.enumValues, ['system', 'user', 'assistant', 'tool'])
  })

  test('auth stores only a unique SHA-256 token hash with expiry and revocation', () => {
    assert.ok(columnNames('auth_tokens').includes('token_hash'))
    assert.ok(!columnNames('auth_tokens').includes('token'))
    assert.ok(!columnNames('auth_tokens').some((name) => name.includes('raw')))
    const tokenHash = configOf('auth_tokens').columns.find((column) => column.name === 'token_hash')
    assert.equal(tokenHash?.isUnique, true)
    const expiresAt = configOf('auth_tokens').columns.find((column) => column.name === 'expires_at')
    assert.equal(expiresAt?.notNull, true)
    assert.ok(columnNames('auth_tokens').includes('revoked_at'))
    assert.ok(checkNames('auth_tokens').includes('auth_tokens_token_hash_check'))
    assert.equal(fkOnDelete('auth_tokens', 'user_id'), 'cascade')
  })

  test('user profile has required fields, dietary enum and budget constraint', () => {
    const columns = columnNames('user_profiles')
    for (const column of ['user_id', 'name', 'delivery_address', 'city', 'dietary_preference', 'allergens', 'default_budget']) {
      assert.ok(columns.includes(column), column)
    }
    assert.ok(checkNames('user_profiles').includes('user_profiles_default_budget_check'))
    assert.equal(fkOnDelete('user_profiles', 'user_id'), 'cascade')
  })

  test('catalogue columns preserve every dataset field with checks and indexes', () => {
    assert.deepEqual(columnNames('restaurants'), [
      'id', 'name', 'city', 'cuisine', 'description', 'lat', 'lng', 'rating',
      'open_hours', 'is_open', 'price_band', 'created_at', 'updated_at',
    ])
    assert.deepEqual(columnNames('dishes'), [
      'id', 'restaurant_id', 'name', 'veg_type', 'jain_friendly', 'spice_level',
      'allergens', 'price', 'prep_minutes', 'rating', 'created_at', 'updated_at',
    ])
    assert.ok(checkNames('dishes').includes('dishes_spice_level_check'))
    assert.match(sqlText(configOf('dishes').checks.find((c) => c.name === 'dishes_spice_level_check')?.value), /BETWEEN 0 AND 5/)
    assert.ok(checkNames('dishes').includes('dishes_price_check'))
    assert.ok(checkNames('dishes').includes('dishes_rating_check'))
    assert.ok(checkNames('restaurants').includes('restaurants_price_band_check'))
    assert.ok(checkNames('restaurants').includes('restaurants_lat_check'))
    assert.ok(checkNames('restaurants').includes('restaurants_lng_check'))
    assert.ok(checkNames('restaurants').includes('restaurants_open_hours_check'))

    assert.equal(fkOnDelete('dishes', 'restaurant_id'), 'cascade')
    const allergenIndex = indexOf('dishes', 'dishes_allergens_gin_idx')
    assert.equal(allergenIndex.config.method, 'gin')
    assert.equal(indexOf('dishes', 'dishes_restaurant_id_idx').config.unique, false)
    assert.equal(indexOf('restaurants', 'restaurants_city_idx').config.unique, false)
  })

  test('commerce tables enforce ownership, uniqueness, snapshots and totals', () => {
    const activeCart = indexOf('carts', 'carts_one_active_per_user_idx')
    assert.equal(activeCart.config.unique, true)
    assert.match(sqlText(activeCart.config.where), /'ACTIVE'/)
    assert.equal(fkOnDelete('carts', 'user_id'), 'cascade')
    assert.equal(fkOnDelete('carts', 'restaurant_id'), 'restrict')

    assert.equal(indexOf('cart_items', 'cart_items_cart_id_dish_id_unique').config.unique, true)
    assert.ok(checkNames('cart_items').includes('cart_items_quantity_check'))
    assert.equal(fkOnDelete('cart_items', 'cart_id'), 'cascade')
    assert.equal(fkOnDelete('cart_items', 'dish_id'), 'cascade')

    assert.equal(fkOnDelete('orders', 'user_id'), 'restrict')
    assert.equal(fkOnDelete('orders', 'restaurant_id'), 'restrict')
    for (const name of [
      'orders_total_matches_subtotal_check',
      'orders_cancellation_check',
      'orders_idempotency_key_check',
      'orders_delivery_address_not_blank_check',
    ]) {
      assert.ok(checkNames('orders').includes(name), name)
    }
    const idempotency = indexOf('orders', 'orders_user_id_idempotency_key_unique')
    assert.equal(idempotency.config.unique, true)
    assert.match(sqlText(idempotency.config.where), /IS NOT NULL/)

    assert.ok(columnNames('order_items').includes('unit_price'))
    assert.ok(columnNames('order_items').includes('dish_name'))
    assert.equal(fkOnDelete('order_items', 'order_id'), 'cascade')
    assert.equal(fkOnDelete('order_items', 'dish_id'), 'set null')
    const dishId = configOf('order_items').columns.find((column) => column.name === 'dish_id')
    assert.equal(dishId?.notNull, false)

    assert.equal(fkOnDelete('order_status_history', 'order_id'), 'cascade')
    assert.ok(checkNames('order_status_history').includes('order_status_history_transition_check'))
    const transitionSql = sqlText(
      configOf('order_status_history').checks.find((c) => c.name === 'order_status_history_transition_check')?.value,
    )
    assert.match(transitionSql, /PLACED/)
    assert.match(transitionSql, /CANCELLED/)
    assert.match(transitionSql, /DELIVERED/)
    assert.equal(indexOf('order_status_history', 'order_status_history_order_id_to_status_unique').config.unique, true)
  })

  test('order confirmations store expiry, user, cart version, preview and one-time consumption', () => {
    for (const column of ['user_id', 'cart_id', 'cart_version', 'preview_snapshot', 'expires_at', 'consumed_at', 'order_id']) {
      assert.ok(columnNames('order_confirmations').includes(column), column)
    }
    for (const name of [
      'order_confirmations_cart_version_check',
      'order_confirmations_preview_snapshot_check',
      'order_confirmations_expiry_check',
      'order_confirmations_consumption_check',
    ]) {
      assert.ok(checkNames('order_confirmations').includes(name), name)
    }
    const orderId = configOf('order_confirmations').columns.find((column) => column.name === 'order_id')
    assert.equal(orderId?.isUnique, true)
    assert.equal(fkOnDelete('order_confirmations', 'user_id'), 'cascade')
    assert.equal(fkOnDelete('order_confirmations', 'cart_id'), 'cascade')
    assert.equal(fkOnDelete('order_confirmations', 'order_id'), 'restrict')
  })

  test('genie tables keep conversations per user and tool metadata without token columns', () => {
    assert.equal(fkOnDelete('conversations', 'user_id'), 'cascade')
    assert.equal(fkOnDelete('messages', 'conversation_id'), 'cascade')
    const messageColumns = columnNames('messages')
    assert.ok(messageColumns.includes('role'))
    assert.ok(messageColumns.includes('content'))
    assert.ok(messageColumns.includes('tool_calls'))
    assert.ok(messageColumns.includes('tool_call_id'))
    assert.ok(!messageColumns.some((name) => /token|secret|password|authorization/i.test(name)))
    assert.ok(checkNames('messages').includes('messages_tool_calls_array_check'))
    assert.ok(checkNames('messages').includes('messages_tool_role_requires_call_id_check'))
  })
})

describe('generated migration files', () => {
  const sqlFiles = readdirSync(MIGRATIONS_DIR)
    .filter((file) => file.endsWith('.sql'))
    .sort()

  test('journal and migration files are present', () => {
    assert.deepEqual(sqlFiles, [
      '0000_initial_schema.sql',
      '0001_order_lifecycle_guards.sql',
      '0002_high_shadow_king.sql',
      '0003_tiny_tarantula.sql',
      '0004_lucky_patriot.sql',
      '0005_integrity_and_approval_guards.sql',
      '0006_delivery_location_and_order_eta.sql',
      '0007_group_orders.sql',
    ])
    const journal = JSON.parse(readFileSync(join(MIGRATIONS_DIR, 'meta', '_journal.json'), 'utf8')) as {
      entries: { tag: string }[]
    }
    assert.deepEqual(journal.entries.map((entry) => entry.tag), [
      '0000_initial_schema',
      '0001_order_lifecycle_guards',
      '0002_high_shadow_king',
      '0003_tiny_tarantula',
      '0004_lucky_patriot',
      '0005_integrity_and_approval_guards',
      '0006_delivery_location_and_order_eta',
      '0007_group_orders',
    ])
  })

  test('initial migration creates every table, enum, constraint and index', () => {
    const sql = readFileSync(join(MIGRATIONS_DIR, '0000_initial_schema.sql'), 'utf8')
    const approvalsSql = readFileSync(join(MIGRATIONS_DIR, '0003_tiny_tarantula.sql'), 'utf8')
    const guardsSql = readFileSync(join(MIGRATIONS_DIR, '0005_integrity_and_approval_guards.sql'), 'utf8')
    for (const table of Object.keys(tables)) {
      if (table === 'order_confirmation_approvals') {
        assert.match(approvalsSql, new RegExp(`CREATE TABLE "${table}"`), table)
      } else {
        assert.match(sql, new RegExp(`CREATE TABLE "${table}"`), table)
      }
    }
    assert.match(guardsSql, /user_profiles_allergens_supported_check/)
    assert.match(guardsSql, /order_confirmation_approvals_guard/)
    assert.match(guardsSql, /user_profiles_invalidate_confirmations/)
    assert.match(guardsSql, /cart_items_guard_active_cart/)
    assert.match(guardsSql, /order_items_guard_restaurant/)
    for (const type of [
      'allergen',
      'cart_status',
      'dietary_preference',
      'dish_veg_type',
      'message_role',
      'order_actor',
      'order_status',
    ]) {
      assert.match(sql, new RegExp(`CREATE TYPE "public"\\."${type}" AS ENUM`), type)
    }
    assert.match(sql, /"token_hash" varchar\(64\) NOT NULL/)
    assert.match(sql, /CONSTRAINT "auth_tokens_token_hash_unique" UNIQUE\("token_hash"\)/)
    assert.match(sql, /USING gin \("allergens"\)/)
    assert.match(sql, /CREATE UNIQUE INDEX "carts_one_active_per_user_idx"[^\n]*WHERE "carts"\."status" = 'ACTIVE'/)
    assert.match(sql, /CREATE UNIQUE INDEX "orders_user_id_idempotency_key_unique"[^\n]*WHERE "orders"\."idempotency_key" IS NOT NULL/)
    assert.match(sql, /ON DELETE set null/)
    assert.match(sql, /ON DELETE restrict/)
    assert.match(sql, /ON DELETE cascade/)
  })

  test('custom migration adds lifecycle, cart-version and confirmation guards', () => {
    const sql = readFileSync(join(MIGRATIONS_DIR, '0001_order_lifecycle_guards.sql'), 'utf8')
    assert.match(sql, /CREATE OR REPLACE FUNCTION "public"\."twiggy_guard_order_status"/)
    assert.match(sql, /CREATE TRIGGER "orders_guard_status"/)
    assert.match(sql, /CREATE OR REPLACE FUNCTION "public"\."twiggy_bump_cart_version"/)
    assert.match(sql, /CREATE TRIGGER "cart_items_bump_cart_version"/)
    assert.match(sql, /CREATE OR REPLACE FUNCTION "public"\."twiggy_bump_cart_version_on_cart_update"/)
    assert.match(sql, /CREATE TRIGGER "carts_bump_version_on_change"/)
    assert.match(sql, /CREATE OR REPLACE FUNCTION "public"\."twiggy_guard_cart_item_restaurant"/)
    assert.match(sql, /CREATE TRIGGER "cart_items_guard_restaurant"/)
    assert.match(sql, /CREATE OR REPLACE FUNCTION "public"\."twiggy_guard_order_status_history"/)
    assert.match(sql, /CREATE TRIGGER "order_status_history_guard"/)
    assert.match(sql, /CREATE OR REPLACE FUNCTION "public"\."twiggy_guard_order_confirmation"/)
    assert.match(sql, /CREATE TRIGGER "order_confirmations_guard"/)
    assert.match(sql, /invalid order status transition/)
    assert.match(sql, /already been consumed/)
  })
})
