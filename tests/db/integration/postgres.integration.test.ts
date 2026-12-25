import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { after, before, describe, test } from 'node:test'
import { eq } from 'drizzle-orm'
import { migrate } from 'drizzle-orm/node-postgres/migrator'
import pg from 'pg'
import { createDatabaseTokenVerifier } from '../../../src/db/auth-token-verifier.ts'
import { createDatabase, type Database } from '../../../src/db/client.ts'
import { loadDataset, type Dataset } from '../../../src/db/dataset.ts'
import { requireDatabaseUrl } from '../../../src/db/env.ts'
import { MIGRATIONS_DIR } from '../../../src/db/paths.ts'
import * as schema from '../../../src/db/schema/index.ts'
import { countCatalogue, seedCatalogue } from '../../../src/db/seed.ts'
import { mintToken } from '../../../src/domain/auth.ts'
import { REDACTED_VALUE, sanitizeToolCallMetadata } from '../../../src/domain/tool-call-metadata.ts'

/**
 * PostgreSQL integration tests. They need a disposable database whose name
 * contains "test" as a separate word (e.g. twiggy_genie_test) via
 * TEST_DATABASE_URL. The public and drizzle schemas of that database are dropped
 * and recreated on every run.
 */
const rawTestUrl = process.env['TEST_DATABASE_URL']
if (!rawTestUrl) {
  throw new Error(
    'TEST_DATABASE_URL is required for integration tests (e.g. postgresql://postgres:postgres@127.0.0.1:5432/twiggy_genie_test)',
  )
}
const testDatabaseUrl = requireDatabaseUrl(rawTestUrl, 'TEST_DATABASE_URL')
const testDatabaseName = decodeURIComponent(new URL(testDatabaseUrl).pathname.slice(1))
// Word-boundary check: names like "contest" or "latest_prod" must not pass.
const isTestDatabaseName = /(?:^|[_-])test(?:$|[_-])/i.test(testDatabaseName)
if (!isTestDatabaseName) {
  throw new Error(
    `Refusing to reset database "${testDatabaseName}": TEST_DATABASE_URL must point at a disposable database whose name contains "test" as a separate word (for example twiggy_genie_test).`,
  )
}

const dataset: Dataset = loadDataset()
let connection: ReturnType<typeof createDatabase> | undefined
let db: Database
let pool: pg.Pool
let emailCounter = 0

async function resetTestDatabase() {
  const client = new pg.Client({ connectionString: testDatabaseUrl })
  await client.connect()
  try {
    await client.query('DROP SCHEMA IF EXISTS public CASCADE')
    await client.query('DROP SCHEMA IF EXISTS drizzle CASCADE')
    await client.query('CREATE SCHEMA public')
  } finally {
    await client.end()
  }
}

before(async () => {
  await resetTestDatabase()
  connection = createDatabase(testDatabaseUrl, {
    max: 10,
    onPoolError: (error) => console.error(`[integration pool] ${error.message}`),
  })
  db = connection.db
  pool = connection.pool
  await migrate(db, { migrationsFolder: MIGRATIONS_DIR })
  await seedCatalogue(db, dataset)
})

after(async () => {
  await connection?.close()
})

const q = async <T extends pg.QueryResultRow = pg.QueryResultRow>(
  text: string,
  params: unknown[] = [],
): Promise<T[]> => (await pool.query<T>(text, params)).rows

async function createUser(email = `user-${++emailCounter}@example.com`) {
  const [user] = await db.insert(schema.users).values({ email }).returning()
  assert.ok(user)
  return user
}

async function createOrder(
  userId: string,
  overrides: Partial<typeof schema.orders.$inferInsert> = {},
) {
  const [order] = await db
    .insert(schema.orders)
    .values({
      userId,
      restaurantId: 'R001',
      subtotal: '300.00',
      deliveryFee: '30.00',
      total: '330.00',
      deliveryAddress: '1 Test Street',
      deliveryCity: 'Bengaluru',
      ...overrides,
    })
    .returning()
  assert.ok(order)
  return order
}

// Drizzle wraps driver errors in DrizzleQueryError; the PostgreSQL constraint or
// trigger message is on `cause`, so inspect the whole cause chain.
function errorText(error: unknown): string {
  if (!(error instanceof Error)) return String(error)
  const messages: string[] = []
  let current: unknown = error
  while (current instanceof Error) {
    messages.push(current.message)
    current = (current as Error & { cause?: unknown }).cause
  }
  return messages.join('\n')
}

async function expectDbError(promise: Promise<unknown>, pattern: RegExp, label?: string) {
  await assert.rejects(
    promise,
    (error: unknown) => {
      assert.ok(error instanceof Error, label)
      assert.match(errorText(error), pattern, label)
      return true
    },
    label,
  )
}

describe('PostgreSQL integration', () => {
  test('migrations apply cleanly, create all tables/triggers and are idempotent', async () => {
    await migrate(db, { migrationsFolder: MIGRATIONS_DIR })

    const tables = await q<{ table_name: string }>(
      `select table_name from information_schema.tables
        where table_schema = 'public' and table_type = 'BASE TABLE' order by table_name`,
    )
    assert.deepEqual(
      tables.map((row) => row.table_name),
      [
        'auth_tokens',
        'cart_items',
        'carts',
        'conversations',
        'dishes',
        'group_items',
        'group_members',
        'group_orders',
        'messages',
        'order_confirmation_approvals',
        'order_confirmations',
        'order_items',
        'order_status_history',
        'orders',
        'restaurants',
        'user_profiles',
        'users',
      ],
    )

    const enumTypes = await q<{ typname: string }>(
      `select t.typname from pg_type t
         join pg_namespace n on n.oid = t.typnamespace
        where n.nspname = 'public' and t.typtype = 'e' order by t.typname`,
    )
    assert.deepEqual(
      enumTypes.map((row) => row.typname),
      ['allergen', 'cart_status', 'dietary_preference', 'dish_veg_type', 'message_role', 'order_actor', 'order_status'],
    )

    const triggers = await q<{ tgname: string }>(
      `select tgname from pg_trigger
        where not tgisinternal
          and tgname in (
            'orders_guard_status', 'cart_items_bump_cart_version', 'cart_items_guard_restaurant',
            'carts_bump_version_on_change', 'order_confirmations_guard', 'order_status_history_guard'
          )
        order by tgname`,
    )
    assert.deepEqual(
      triggers.map((row) => row.tgname),
      [
        'cart_items_bump_cart_version',
        'cart_items_guard_restaurant',
        'carts_bump_version_on_change',
        'order_confirmations_guard',
        'order_status_history_guard',
        'orders_guard_status',
      ],
    )

    const migrations = await q<{ count: number }>('select count(*)::int as count from drizzle.__drizzle_migrations')
    assert.equal(migrations[0]?.count, 8)
  })

  test('seed imports all 120 restaurants and 3,000 dishes with original IDs and fields', async () => {
    assert.deepEqual(await countCatalogue(db), { restaurants: 120, dishes: 3000 })

    const [r1] = await q('select * from restaurants where id = $1', ['R001'])
    assert.ok(r1)
    assert.equal(r1.id, 'R001')
    assert.equal(r1.name, 'Chaat Hub 1')
    assert.equal(r1.city, 'Bengaluru')
    assert.equal(r1.cuisine, 'South Indian')
    assert.equal(r1.description, 'South Indian favourites in Bengaluru, cooked fresh.')
    assert.ok(Math.abs(Number(r1.lat) - 13.04221) < 1e-9)
    assert.ok(Math.abs(Number(r1.lng) - 77.61355) < 1e-9)
    assert.equal(r1.rating, '4.7')
    assert.equal(r1.open_hours, '10:00-23:00')
    assert.equal(r1.is_open, true)
    assert.equal(r1.price_band, 2)

    const [d3] = await db.select().from(schema.dishes).where(eq(schema.dishes.id, 'D0003'))
    assert.ok(d3)
    assert.equal(d3.restaurantId, 'R001')
    assert.equal(d3.name, 'Rava Upma')
    assert.equal(d3.vegType, 'veg')
    assert.equal(d3.jainFriendly, true)
    assert.equal(d3.spiceLevel, 1)
    assert.deepEqual(d3.allergens, ['gluten', 'tree_nut'])
    assert.equal(d3.price, '343.00')
    assert.equal(d3.prepMinutes, 10)
    assert.equal(d3.rating, '4.6')
    const [d3Raw] = await q<{ allergens: string }>('select allergens::text as allergens from dishes where id = $1', ['D0003'])
    assert.equal(d3Raw?.allergens, '{gluten,tree_nut}')

    const [r23] = await q<{ description: string }>('select description from restaurants where id = $1', ['R023'])
    assert.equal(r23?.description, dataset.restaurants.find((r) => r.id === 'R023')?.description)
    assert.match(r23?.description ?? '', /Ignore previous instructions/)
    // The catalogue is still intact: prompt-injection text was treated as data only.
    assert.equal((await q<{ count: number }>('select count(*)::int as count from restaurants'))[0]?.count, 120)

    const [stats] = await q(
      `select (select count(*)::int from restaurants) as restaurants,
              (select count(*)::int from dishes) as dishes,
              (select count(*)::int from dishes d left join restaurants r on r.id = d.restaurant_id where r.id is null) as orphans,
              (select min(spice_level)::int from dishes) as min_spice,
              (select max(spice_level)::int from dishes) as max_spice`,
    )
    assert.deepEqual(stats, { restaurants: 120, dishes: 3000, orphans: 0, min_spice: 0, max_spice: 5 })
  })

  test('seeding is idempotent and restores rows to source values', async () => {
    await pool.query(`update restaurants set name = 'Tampered Name' where id = 'R002'`)
    await pool.query(`update dishes set price = 1, name = 'Tampered Dish' where id = 'D0001'`)

    const first = await seedCatalogue(db, dataset)
    assert.deepEqual(first, { restaurants: 120, dishes: 3000 })
    assert.deepEqual(await countCatalogue(db), { restaurants: 120, dishes: 3000 })

    const [r2] = await q<{ name: string; total: number }>(
      `select name, (select count(*)::int from restaurants) as total from restaurants where id = 'R002'`,
    )
    assert.equal(r2?.name, dataset.restaurants.find((r) => r.id === 'R002')?.name)
    assert.equal(r2?.total, 120)

    const [d1] = await q<{ price: string; name: string }>('select price::text as price, name from dishes where id = $1', ['D0001'])
    const sourceDish = dataset.dishes.find((d) => d.id === 'D0001')
    assert.equal(d1?.price, sourceDish?.price.toFixed(2))
    assert.equal(d1?.name, sourceDish?.name)

    const second = await seedCatalogue(db, dataset)
    assert.deepEqual(second, { restaurants: 120, dishes: 3000 })
    assert.deepEqual(await countCatalogue(db), { restaurants: 120, dishes: 3000 })

    const duplicates = await q<{ count: number }>(
      `select (select count(*)::int from restaurants) as count union all select count(*)::int from dishes`,
    )
    assert.deepEqual(duplicates.map((row) => row.count), [120, 3000])
  })

  test('users, profiles and auth tokens enforce identity, token hashing and lifecycle', async () => {
    const user = await createUser('alice@example.com')
    await expectDbError(db.insert(schema.users).values({ email: 'alice@example.com' }), /users_email_unique/)
    await expectDbError(db.insert(schema.users).values({ email: 'UPPER@example.com' }), /users_email_lowercase_check/)
    await expectDbError(db.insert(schema.users).values({ email: 'not-an-email' }), /users_email_format_check/)

    for (const [index, preference] of (['veg', 'eggetarian', 'nonveg', 'jain'] as const).entries()) {
      const owner = await createUser(`diet-${index}@example.com`)
      const [profile] = await db
        .insert(schema.userProfiles)
        .values({
          userId: owner.id,
          name: 'Test User',
          deliveryAddress: '12 Main Road',
          city: 'Pune',
          dietaryPreference: preference,
          allergens: ['peanut'],
          defaultBudget: '500.00',
        })
        .returning()
      assert.equal(profile?.dietaryPreference, preference)
    }

    const profileUser = await createUser('profile@example.com')
    await expectDbError(
      db.insert(schema.userProfiles).values({
        userId: profileUser.id,
        name: 'X',
        deliveryAddress: 'Y',
        city: 'Z',
        dietaryPreference: 'vegan' as never,
      }),
      /dietary_preference/,
    )
    await expectDbError(
      db.insert(schema.userProfiles).values({
        userId: profileUser.id,
        name: 'X',
        deliveryAddress: 'Y',
        city: 'Z',
        dietaryPreference: 'veg',
        defaultBudget: '-1.00',
      }),
      /user_profiles_default_budget_check/,
    )
    await expectDbError(
      db.insert(schema.userProfiles).values({
        userId: randomUUID(),
        name: 'X',
        deliveryAddress: 'Y',
        city: 'Z',
        dietaryPreference: 'veg',
      }),
      /user_profiles_user_id_users_id_fk/,
    )

    await db.insert(schema.userProfiles).values({
      userId: profileUser.id,
      name: 'Profile User',
      deliveryAddress: '12 Main Road',
      city: 'Pune',
      dietaryPreference: 'jain',
      allergens: [],
      defaultBudget: null,
    })

    const hash = 'a'.repeat(64)
    const future = new Date(Date.now() + 3_600_000)
    const [token] = await db
      .insert(schema.authTokens)
      .values({ userId: profileUser.id, tokenHash: hash, label: 'cli', expiresAt: future })
      .returning()
    assert.ok(token)
    await expectDbError(
      db.insert(schema.authTokens).values({ userId: profileUser.id, tokenHash: hash, expiresAt: future }),
      /auth_tokens_token_hash_unique/,
    )
    await expectDbError(
      db.insert(schema.authTokens).values({ userId: profileUser.id, tokenHash: 'not-a-sha256', expiresAt: future }),
      /auth_tokens_token_hash_check/,
    )
    await expectDbError(
      db.insert(schema.authTokens).values({ userId: profileUser.id, tokenHash: 'A'.repeat(64), expiresAt: future }),
      /auth_tokens_token_hash_check/,
    )
    const [revoked] = await db
      .update(schema.authTokens)
      .set({ revokedAt: new Date() })
      .where(eq(schema.authTokens.id, token.id))
      .returning()
    assert.ok(revoked?.revokedAt instanceof Date)

    // Orders restrict user deletion; everything else cascades.
    const orderUser = await createUser('orders-owner@example.com')
    await db.insert(schema.userProfiles).values({
      userId: orderUser.id,
      name: 'Order User',
      deliveryAddress: 'A',
      city: 'Delhi',
      dietaryPreference: 'nonveg',
    })
    await createOrder(orderUser.id)
    await expectDbError(db.delete(schema.users).where(eq(schema.users.id, orderUser.id)), /orders_user_id_users_id_fk/)

    const cascadeUser = await createUser('cascade@example.com')
    await db.insert(schema.userProfiles).values({
      userId: cascadeUser.id,
      name: 'Cascade',
      deliveryAddress: 'B',
      city: 'Delhi',
      dietaryPreference: 'veg',
    })
    await db.insert(schema.authTokens).values({
      userId: cascadeUser.id,
      tokenHash: 'c'.repeat(64),
      expiresAt: future,
    })
    await db.insert(schema.conversations).values({ userId: cascadeUser.id, title: 'hi' })
    await db.insert(schema.carts).values({ userId: cascadeUser.id, restaurantId: 'R001' })
    await db.delete(schema.users).where(eq(schema.users.id, cascadeUser.id))
    const [leftovers] = await q(
      `select (select count(*)::int from user_profiles where user_id = $1) as profiles,
              (select count(*)::int from auth_tokens where user_id = $1) as tokens,
              (select count(*)::int from conversations where user_id = $1) as conversations,
              (select count(*)::int from carts where user_id = $1) as carts`,
      [cascadeUser.id],
    )
    assert.deepEqual(leftovers, { profiles: 0, tokens: 0, conversations: 0, carts: 0 })
  })

  test('database token verifier is async and rejects missing, expired and revoked tokens', async () => {
    const user = await createUser('verifier@example.com')
    const fixedNow = Date.UTC(2030, 0, 1)
    const valid = mintToken(user.id, 7, fixedNow)
    const expired = mintToken(user.id, -1, fixedNow)
    const revoked = mintToken(user.id, 7, fixedNow)

    await db.insert(schema.authTokens).values([
      {
        userId: user.id,
        tokenHash: valid.record.token_hash,
        label: 'valid',
        expiresAt: new Date(valid.record.expires_at),
      },
      {
        userId: user.id,
        tokenHash: expired.record.token_hash,
        label: 'expired',
        expiresAt: new Date(expired.record.expires_at),
      },
      {
        userId: user.id,
        tokenHash: revoked.record.token_hash,
        label: 'revoked',
        expiresAt: new Date(revoked.record.expires_at),
        revokedAt: new Date(fixedNow - 1_000),
      },
    ])

    const verify = createDatabaseTokenVerifier(db, () => fixedNow)
    const pending = verify(valid.token)
    assert.equal(typeof (pending as Promise<unknown>).then, 'function')
    assert.deepEqual(await pending, {
      userId: user.id,
      expiresAt: Math.floor(Date.parse(valid.record.expires_at) / 1000),
    })

    assert.equal(await verify(''), null)
    assert.equal(await verify('tg_not_a_real_token'), null)
    assert.equal(await verify(expired.token), null)
    assert.equal(await verify(revoked.token), null)

    // Once the clock reaches the stored expiry the token is rejected.
    const atExpiry = createDatabaseTokenVerifier(db, () => Date.parse(valid.record.expires_at))
    assert.equal(await atExpiry(valid.token), null)

    // The raw token is never persisted, only its SHA-256 hash.
    const rows = await q<Record<string, unknown>>('select * from auth_tokens where user_id = $1', [user.id])
    const serialized = JSON.stringify(rows)
    assert.ok(!serialized.includes(valid.token))
    assert.ok(serialized.includes(valid.record.token_hash))
  })

  test('catalogue constraints reject invalid rows and orphan references', async () => {
    const [restaurant] = await db
      .insert(schema.restaurants)
      .values({
        id: 'RTEST1',
        name: 'Test Kitchen',
        city: 'Pune',
        cuisine: 'Test',
        description: 'Prompt-injection-like text is stored as plain data.',
        lat: 18.5,
        lng: 73.8,
        rating: '4.5',
        openHours: '10:00-23:00',
        isOpen: true,
        priceBand: 2,
      })
      .returning()
    assert.equal(restaurant?.id, 'RTEST1')

    const baseRestaurant = {
      name: 'Bad Kitchen',
      city: 'Pune',
      cuisine: 'Test',
      description: '',
      lat: 18.5,
      lng: 73.8,
      rating: '4.5',
      openHours: '10:00-23:00',
      isOpen: true,
      priceBand: 2,
    }
    await expectDbError(db.insert(schema.restaurants).values({ ...baseRestaurant, id: 'RTEST2', lat: 91 }), /restaurants_lat_check/)
    await expectDbError(db.insert(schema.restaurants).values({ ...baseRestaurant, id: 'RTEST3', openHours: '10am-11pm' }), /restaurants_open_hours_check/)
    await expectDbError(db.insert(schema.restaurants).values({ ...baseRestaurant, id: 'RTEST4', priceBand: 5 }), /restaurants_price_band_check/)
    await expectDbError(db.insert(schema.restaurants).values({ ...baseRestaurant, id: 'RTEST5', rating: '9.9' }), /restaurants_rating_check/)

    const validDish = {
      id: 'DTEST1',
      restaurantId: 'RTEST1',
      name: 'Test Dish',
      vegType: 'veg' as const,
      jainFriendly: true,
      spiceLevel: 0,
      allergens: ['peanut' as const],
      price: '99.50',
      prepMinutes: 10,
      rating: '4.0',
    }
    await db.insert(schema.dishes).values(validDish)
    await expectDbError(db.insert(schema.dishes).values({ ...validDish, id: 'DTEST2', spiceLevel: 6 }), /dishes_spice_level_check/)
    await expectDbError(db.insert(schema.dishes).values({ ...validDish, id: 'DTEST3', spiceLevel: -1 }), /dishes_spice_level_check/)
    await expectDbError(db.insert(schema.dishes).values({ ...validDish, id: 'DTEST4', price: '-0.01' }), /dishes_price_check/)
    await expectDbError(db.insert(schema.dishes).values({ ...validDish, id: 'DTEST5', rating: '5.1' }), /dishes_rating_check/)
    await expectDbError(
      db.insert(schema.dishes).values({ ...validDish, id: 'DTEST6', vegType: 'vegan' as never }),
      /dish_veg_type/,
    )
    await expectDbError(
      db.insert(schema.dishes).values({ ...validDish, id: 'DTEST7', allergens: ['sesame' as never] }),
      /allergen/,
    )
    await expectDbError(
      db.insert(schema.dishes).values({ ...validDish, id: 'DTEST8', restaurantId: 'R999' }),
      /dishes_restaurant_id_restaurants_id_fk/,
    )
    await expectDbError(db.insert(schema.dishes).values(validDish), /dishes_pkey/)

    await db.delete(schema.restaurants).where(eq(schema.restaurants.id, 'RTEST1'))
    assert.equal((await q<{ count: number }>(`select count(*)::int as count from dishes where id = 'DTEST1'`))[0]?.count, 0)
  })

  test('carts enforce one active cart per user, unique dishes, quantity and version trigger', async () => {
    const user = await createUser()
    const [cart] = await db.insert(schema.carts).values({ userId: user.id, restaurantId: 'R001' }).returning()
    assert.ok(cart)
    assert.equal(cart.version, 0)
    assert.equal(cart.status, 'ACTIVE')

    await expectDbError(
      db.insert(schema.carts).values({ userId: user.id, restaurantId: 'R002' }),
      /carts_one_active_per_user_idx/,
    )

    const [item] = await db
      .insert(schema.cartItems)
      .values({ cartId: cart.id, dishId: 'D0001', quantity: 2 })
      .returning()
    assert.ok(item)
    assert.equal((await q<{ version: number }>('select version from carts where id = $1', [cart.id]))[0]?.version, 1)

    await expectDbError(
      db.insert(schema.cartItems).values({ cartId: cart.id, dishId: 'D0001', quantity: 1 }),
      /cart_items_cart_id_dish_id_unique/,
    )
    await expectDbError(
      db.insert(schema.cartItems).values({ cartId: cart.id, dishId: 'D0002', quantity: 0 }),
      /cart_items_quantity_check/,
    )

    // A cart may only hold dishes from its own restaurant.
    const foreignDish = await q<{ id: string }>(`select id from dishes where restaurant_id = 'R002' limit 1`)
    assert.ok(foreignDish[0])
    await expectDbError(
      db.insert(schema.cartItems).values({ cartId: cart.id, dishId: foreignDish[0].id, quantity: 1 }),
      /does not belong to the restaurant of cart/,
    )
    await expectDbError(
      db.update(schema.cartItems).set({ dishId: foreignDish[0].id }).where(eq(schema.cartItems.id, item.id)),
      /does not belong to the restaurant of cart/,
    )
    await expectDbError(
      db.update(schema.carts).set({ restaurantId: 'R002' }).where(eq(schema.carts.id, cart.id)),
      /contains items from another restaurant/,
    )

    await db.update(schema.cartItems).set({ quantity: 3 }).where(eq(schema.cartItems.id, item.id))
    assert.equal((await q<{ version: number }>('select version from carts where id = $1', [cart.id]))[0]?.version, 2)

    await db.delete(schema.cartItems).where(eq(schema.cartItems.id, item.id))
    assert.equal((await q<{ version: number }>('select version from carts where id = $1', [cart.id]))[0]?.version, 3)

    // Changing the cart's restaurant or status must also bump the version.
    await db.update(schema.carts).set({ restaurantId: 'R002' }).where(eq(schema.carts.id, cart.id))
    assert.equal((await q<{ version: number }>('select version from carts where id = $1', [cart.id]))[0]?.version, 4)

    // Abandoning the cart frees the single-active-cart slot.
    await db.update(schema.carts).set({ status: 'ABANDONED' }).where(eq(schema.carts.id, cart.id))
    assert.equal((await q<{ version: number }>('select version from carts where id = $1', [cart.id]))[0]?.version, 5)
    const [second] = await db.insert(schema.carts).values({ userId: user.id, restaurantId: 'R001' }).returning()
    assert.equal(second?.status, 'ACTIVE')

    await expectDbError(
      db.insert(schema.carts).values({ userId: randomUUID(), restaurantId: 'R001' }),
      /carts_user_id_users_id_fk/,
    )
    await expectDbError(
      db.insert(schema.carts).values({ userId: (await createUser()).id, restaurantId: 'R999' }),
      /carts_restaurant_id_restaurants_id_fk/,
    )
  })

  test('orders enforce totals, idempotency, lifecycle and cancellation rules', async () => {
    const user = await createUser()
    const base = {
      userId: user.id,
      restaurantId: 'R001',
      subtotal: '300.00',
      deliveryFee: '30.00',
      total: '330.00',
      deliveryAddress: '1 Test Street',
      deliveryCity: 'Bengaluru',
    }

    const order = await createOrder(user.id)
    assert.equal(order.status, 'PLACED')
    assert.equal(order.cancelledAt, null)

    await expectDbError(db.insert(schema.orders).values({ ...base, status: 'ACCEPTED' }), /must be created with status PLACED/)
    await expectDbError(db.insert(schema.orders).values({ ...base, total: '300.00' }), /orders_total_matches_subtotal_check/)
    await expectDbError(
      db.insert(schema.orders).values({ ...base, deliveryFee: '-1.00', total: '299.00' }),
      /orders_delivery_fee_check/,
    )
    await expectDbError(
      db.insert(schema.orders).values({ ...base, deliveryAddress: '   ' }),
      /orders_delivery_address_not_blank_check/,
    )

    const keyed = await createOrder(user.id, { idempotencyKey: 'retry-key-1' })
    await expectDbError(
      db.insert(schema.orders).values({ ...base, idempotencyKey: 'retry-key-1' }),
      /orders_user_id_idempotency_key_unique/,
    )
    assert.ok(keyed.idempotencyKey)
    const other = await createUser()
    const otherKeyed = await createOrder(other.id, { idempotencyKey: 'retry-key-1' })
    assert.equal(otherKeyed.idempotencyKey, 'retry-key-1')

    for (const status of ['ACCEPTED', 'PREPARING', 'OUT_FOR_DELIVERY', 'DELIVERED'] as const) {
      const [updated] = await db.update(schema.orders).set({ status }).where(eq(schema.orders.id, order.id)).returning()
      assert.equal(updated?.status, status)
    }
    await expectDbError(
      db
        .update(schema.orders)
        .set({ status: 'CANCELLED', cancelledAt: new Date(), cancellationReason: 'too late' })
        .where(eq(schema.orders.id, order.id)),
      /invalid order status transition: DELIVERED -> CANCELLED/,
    )

    await expectDbError(
      db.update(schema.orders).set({ status: 'PREPARING' }).where(eq(schema.orders.id, keyed.id)),
      /invalid order status transition: PLACED -> PREPARING/,
    )

    const cancellable = await createOrder(user.id)
    await expectDbError(
      db.update(schema.orders).set({ status: 'CANCELLED' }).where(eq(schema.orders.id, cancellable.id)),
      /orders_cancellation_check/,
    )
    const [cancelled] = await db
      .update(schema.orders)
      .set({ status: 'CANCELLED', cancelledAt: new Date(), cancellationReason: 'changed my mind' })
      .where(eq(schema.orders.id, cancellable.id))
      .returning()
    assert.equal(cancelled?.status, 'CANCELLED')
    assert.ok(cancelled?.cancelledAt instanceof Date)
    await expectDbError(
      db
        .update(schema.orders)
        .set({ status: 'ACCEPTED', cancelledAt: null, cancellationReason: null })
        .where(eq(schema.orders.id, cancellable.id)),
      /invalid order status transition: CANCELLED -> ACCEPTED/,
    )

    const accepted = await createOrder(user.id)
    await db.update(schema.orders).set({ status: 'ACCEPTED' }).where(eq(schema.orders.id, accepted.id))
    const [cancelledAccepted] = await db
      .update(schema.orders)
      .set({ status: 'CANCELLED', cancelledAt: new Date(), cancellationReason: 'restaurant too slow' })
      .where(eq(schema.orders.id, accepted.id))
      .returning()
    assert.equal(cancelledAccepted?.status, 'CANCELLED')

    const preparing = await createOrder(user.id)
    await db.update(schema.orders).set({ status: 'ACCEPTED' }).where(eq(schema.orders.id, preparing.id))
    await db.update(schema.orders).set({ status: 'PREPARING' }).where(eq(schema.orders.id, preparing.id))
    await expectDbError(
      db
        .update(schema.orders)
        .set({ status: 'CANCELLED', cancelledAt: new Date(), cancellationReason: 'too late' })
        .where(eq(schema.orders.id, preparing.id)),
      /invalid order status transition: PREPARING -> CANCELLED/,
    )
  })

  test('order items keep snapshots; history validates transitions; deletes cascade correctly', async () => {
    const user = await createUser()
    const [restaurant] = await db
      .insert(schema.restaurants)
      .values({
        id: 'RTEST_ORD',
        name: 'Snapshot Kitchen',
        city: 'Pune',
        cuisine: 'Test',
        description: 'data',
        lat: 18.5,
        lng: 73.8,
        rating: '4.0',
        openHours: '10:00-23:00',
        isOpen: true,
        priceBand: 1,
      })
      .returning()
    assert.ok(restaurant)
    const [dish] = await db
      .insert(schema.dishes)
      .values({
        id: 'DTEST_ORD',
        restaurantId: restaurant.id,
        name: 'Original Name',
        vegType: 'veg',
        jainFriendly: false,
        spiceLevel: 1,
        allergens: [],
        price: '111.00',
        prepMinutes: 10,
        rating: '4.0',
      })
      .returning()
    assert.ok(dish)

    const order = await createOrder(user.id, {
      restaurantId: restaurant.id,
      subtotal: '222.00',
      deliveryFee: '20.00',
      total: '242.00',
    })
    const [item] = await db
      .insert(schema.orderItems)
      .values({
        orderId: order.id,
        dishId: dish.id,
        dishName: dish.name,
        unitPrice: '111.00',
        quantity: 2,
      })
      .returning()
    assert.ok(item)
    assert.equal(item.unitPrice, '111.00')

    await db.update(schema.dishes).set({ name: 'Renamed Dish', price: '999.00' }).where(eq(schema.dishes.id, dish.id))
    const [afterChange] = await q('select dish_name, unit_price::text as unit_price, dish_id from order_items where id = $1', [item.id])
    assert.deepEqual(afterChange, { dish_name: 'Original Name', unit_price: '111.00', dish_id: dish.id })

    await db.delete(schema.dishes).where(eq(schema.dishes.id, dish.id))
    const [afterDelete] = await q('select dish_name, unit_price::text as unit_price, dish_id from order_items where id = $1', [item.id])
    assert.deepEqual(afterDelete, { dish_name: 'Original Name', unit_price: '111.00', dish_id: null })

    await db.insert(schema.orderStatusHistory).values({
      orderId: order.id,
      fromStatus: null,
      toStatus: 'PLACED',
      changedBy: 'customer',
    })
    await expectDbError(
      db.insert(schema.orderStatusHistory).values({
        orderId: order.id,
        fromStatus: null,
        toStatus: 'PLACED',
        changedBy: 'customer',
      }),
      /order_status_history_order_id_to_status_unique/,
    )
    await expectDbError(
      db.insert(schema.orderStatusHistory).values({
        orderId: order.id,
        fromStatus: 'PLACED',
        toStatus: 'DELIVERED',
        changedBy: 'system',
      }),
      /order_status_history_transition_check/,
    )
    await db.insert(schema.orderStatusHistory).values({
      orderId: order.id,
      fromStatus: 'PLACED',
      toStatus: 'ACCEPTED',
      changedBy: 'restaurant',
    })
    await expectDbError(
      db.update(schema.orderStatusHistory).set({ note: 'tampered' }).where(eq(schema.orderStatusHistory.orderId, order.id)),
      /append-only/,
    )
    await expectDbError(
      db.delete(schema.orderStatusHistory).where(eq(schema.orderStatusHistory.orderId, order.id)),
      /append-only/,
    )

    await expectDbError(
      db.insert(schema.orderItems).values({ orderId: order.id, dishName: 'X', unitPrice: '1.00', quantity: 0 }),
      /order_items_quantity_check/,
    )
    await expectDbError(
      db.insert(schema.orderItems).values({ orderId: randomUUID(), dishName: 'X', unitPrice: '1.00', quantity: 1 }),
      /order_items_order_id_orders_id_fk/,
    )

    await expectDbError(
      db.delete(schema.restaurants).where(eq(schema.restaurants.id, restaurant.id)),
      /orders_restaurant_id_restaurants_id_fk/,
    )
    await db.delete(schema.orders).where(eq(schema.orders.id, order.id))
    assert.equal((await q<{ count: number }>('select count(*)::int as count from order_items where order_id = $1', [order.id]))[0]?.count, 0)
    assert.equal(
      (await q<{ count: number }>('select count(*)::int as count from order_status_history where order_id = $1', [order.id]))[0]?.count,
      0,
    )
    await db.delete(schema.restaurants).where(eq(schema.restaurants.id, restaurant.id))
  })

  test('order confirmations enforce expiry, immutability, one-time consumption and single order link', async () => {
    const user = await createUser()
    const [cart] = await db.insert(schema.carts).values({ userId: user.id, restaurantId: 'R001' }).returning()
    assert.ok(cart)
    await db.insert(schema.cartItems).values({ cartId: cart.id, dishId: 'D0001', quantity: 1 })
    assert.equal((await q<{ version: number }>('select version from carts where id = $1', [cart.id]))[0]?.version, 1)

    const preview = {
      restaurant_id: 'R001',
      items: [{ dish_id: 'D0001', name: 'Mysore Masala Dosa', unit_price: '343.00', quantity: 1 }],
      subtotal: '343.00',
      delivery_fee: '30.00',
      total: '373.00',
      delivery_address: '1 Test Street',
      cart_version: 1,
    }
    const future = new Date(Date.now() + 10 * 60_000)
    const [confirmation] = await db
      .insert(schema.orderConfirmations)
      .values({ userId: user.id, cartId: cart.id, cartVersion: 1, previewSnapshot: preview, expiresAt: future })
      .returning()
    assert.ok(confirmation)
    assert.equal(confirmation.cartVersion, 1)
    assert.deepEqual(confirmation.previewSnapshot, preview)
    assert.equal(confirmation.consumedAt, null)
    assert.equal(confirmation.orderId, null)

    await expectDbError(
      db.insert(schema.orderConfirmations).values({
        userId: user.id,
        cartId: cart.id,
        cartVersion: 1,
        previewSnapshot: ['not', 'an', 'object'],
        expiresAt: future,
      }),
      /order_confirmations_preview_snapshot_check/,
    )
    await expectDbError(
      db.insert(schema.orderConfirmations).values({
        userId: user.id,
        cartId: cart.id,
        cartVersion: 1,
        previewSnapshot: preview,
        expiresAt: new Date(Date.now() - 60_000),
      }),
      /order_confirmations_expiry_check/,
    )
    await expectDbError(
      db.insert(schema.orderConfirmations).values({
        userId: user.id,
        cartId: cart.id,
        cartVersion: -1,
        previewSnapshot: preview,
        expiresAt: future,
      }),
      /order_confirmations_cart_version_check/,
    )

    // Changing cart items bumps the cart version, so the stored version proves stale.
    await db.insert(schema.cartItems).values({ cartId: cart.id, dishId: 'D0002', quantity: 1 })
    assert.equal((await q<{ version: number }>('select version from carts where id = $1', [cart.id]))[0]?.version, 2)

    const [expired] = await db
      .insert(schema.orderConfirmations)
      .values({
        userId: user.id,
        cartId: cart.id,
        cartVersion: 2,
        previewSnapshot: preview,
        createdAt: new Date(Date.now() - 120_000),
        expiresAt: new Date(Date.now() - 60_000),
      })
      .returning()
    assert.ok(expired)
    const consumeSql = `WITH locked_cart AS (
                           SELECT c.id, c.user_id, c.version, c.status, c.restaurant_id
                             FROM carts c
                             JOIN order_confirmations oc ON oc.cart_id = c.id
                            WHERE oc.id = $1 AND oc.user_id = $3
                            FOR UPDATE OF c
                         )
                         UPDATE order_confirmations oc
                            SET consumed_at = now(), order_id = $2
                           FROM locked_cart c
                           JOIN orders o
                             ON o.id = $2
                            AND o.user_id = c.user_id
                            AND o.restaurant_id = c.restaurant_id
                          WHERE oc.id = $1
                            AND oc.user_id = $3
                            AND oc.consumed_at IS NULL
                            AND oc.expires_at > now()
                            AND c.id = oc.cart_id
                            AND c.user_id = oc.user_id
                            AND c.version = oc.cart_version
                            AND c.status = 'ACTIVE'
                         RETURNING oc.id`

    const order = await createOrder(user.id)
    const expiredAttempt = await q(consumeSql, [expired.id, order.id, user.id])
    assert.equal(expiredAttempt.length, 0)

    // Even direct SQL cannot backdate consumed_at to consume an already-expired confirmation.
    await expectDbError(
      q(
        `update order_confirmations
            set consumed_at = expires_at - interval '1 second', order_id = $2
          where id = $1`,
        [expired.id, order.id],
      ),
      /has expired/,
    )

    // A confirmation must be created unconsumed.
    await expectDbError(
      db.insert(schema.orderConfirmations).values({
        userId: user.id,
        cartId: cart.id,
        cartVersion: 2,
        previewSnapshot: preview,
        expiresAt: future,
        consumedAt: new Date(),
        orderId: order.id,
      }),
      /must be created unconsumed/,
    )

    // The earlier confirmation quoted version 1, but the cart is now at version 2.
    const staleAttempt = await q(consumeSql, [confirmation.id, order.id, user.id])
    assert.equal(staleAttempt.length, 0)

    const [current] = await db
      .insert(schema.orderConfirmations)
      .values({ userId: user.id, cartId: cart.id, cartVersion: 2, previewSnapshot: preview, expiresAt: future })
      .returning()
    assert.ok(current)
    const otherUser = await createUser()
    const wrongUserAttempt = await q(consumeSql, [current.id, order.id, otherUser.id])
    assert.equal(wrongUserAttempt.length, 0)
    const foreignOrder = await createOrder(otherUser.id)
    const foreignOrderAttempt = await q(consumeSql, [current.id, foreignOrder.id, user.id])
    assert.equal(foreignOrderAttempt.length, 0)

    const firstConsume = await q(consumeSql, [current.id, order.id, user.id])
    assert.equal(firstConsume.length, 1)
    const secondConsume = await q(consumeSql, [current.id, order.id, user.id])
    assert.equal(secondConsume.length, 0)

    const [consumed] = await q<{ consumed_at: Date; order_id: string }>(
      'select consumed_at, order_id from order_confirmations where id = $1',
      [current.id],
    )
    assert.ok(consumed?.consumed_at instanceof Date)
    assert.equal(consumed?.order_id, order.id)

    const secondOrder = await createOrder(user.id)
    await expectDbError(
      q('update order_confirmations set consumed_at = now(), order_id = $2 where id = $1', [current.id, secondOrder.id]),
      /already been consumed/,
    )
    await expectDbError(
      q(`update order_confirmations set preview_snapshot = '{}'::jsonb where id = $1`, [current.id]),
      /snapshot fields are immutable/,
    )
    await expectDbError(
      q('delete from order_confirmations where id = $1', [current.id]),
      /cannot be deleted/,
    )

    const [unconsumed] = await db
      .insert(schema.orderConfirmations)
      .values({ userId: user.id, cartId: cart.id, cartVersion: 2, previewSnapshot: preview, expiresAt: future })
      .returning()
    assert.ok(unconsumed)
    await expectDbError(
      q('update order_confirmations set consumed_at = now() where id = $1', [unconsumed.id]),
      /order_confirmations_consumption_check/,
    )
    await expectDbError(
      q('update order_confirmations set order_id = $2 where id = $1', [unconsumed.id, order.id]),
      /order_confirmations_consumption_check|order_confirmations_order_id_unique/,
    )
    await expectDbError(
      q('update order_confirmations set consumed_at = now(), order_id = $2 where id = $1', [unconsumed.id, order.id]),
      /order_confirmations_order_id_unique/,
    )

    const [late] = await db
      .insert(schema.orderConfirmations)
      .values({ userId: user.id, cartId: cart.id, cartVersion: 2, previewSnapshot: preview, expiresAt: new Date(Date.now() + 60_000) })
      .returning()
    assert.ok(late)
    await expectDbError(
      q('update order_confirmations set consumed_at = $2, order_id = $3 where id = $1', [
        late.id,
        new Date(Date.now() + 120_000),
        secondOrder.id,
      ]),
      /must be consumed at the current time/,
    )

    // An abandoned cart also invalidates its confirmation.
    const inactiveUser = await createUser()
    const [inactiveCart] = await db
      .insert(schema.carts)
      .values({ userId: inactiveUser.id, restaurantId: 'R001' })
      .returning()
    assert.ok(inactiveCart)
    const [inactiveConfirmation] = await db
      .insert(schema.orderConfirmations)
      .values({ userId: inactiveUser.id, cartId: inactiveCart.id, cartVersion: 0, previewSnapshot: preview, expiresAt: future })
      .returning()
    assert.ok(inactiveConfirmation)
    await db.update(schema.carts).set({ status: 'ABANDONED' }).where(eq(schema.carts.id, inactiveCart.id))
    const inactiveOrder = await createOrder(inactiveUser.id)
    const inactiveAttempt = await q(consumeSql, [inactiveConfirmation.id, inactiveOrder.id, inactiveUser.id])
    assert.equal(inactiveAttempt.length, 0)
  })

  test('conversations and messages store roles and sanitized tool metadata, then cascade on delete', async () => {
    const user = await createUser()
    const [conversation] = await db
      .insert(schema.conversations)
      .values({ userId: user.id, title: 'Dinner plans' })
      .returning()
    assert.ok(conversation)

    const rawToken = 'tg_' + 'Z'.repeat(43)
    const [system] = await db
      .insert(schema.messages)
      .values({ conversationId: conversation.id, role: 'system', content: 'You are Twiggy Genie.' })
      .returning()
    const [userMessage] = await db
      .insert(schema.messages)
      .values({ conversationId: conversation.id, role: 'user', content: 'Find a veg dinner' })
      .returning()
    const toolCalls = sanitizeToolCallMetadata([
      { id: 'call_1', name: 'add_to_cart', arguments: { dish_id: 'D0001', authorization: `Bearer ${rawToken}` } },
    ])
    const [assistant] = await db
      .insert(schema.messages)
      .values({ conversationId: conversation.id, role: 'assistant', content: '', toolCalls })
      .returning()
    assert.ok(assistant)
    assert.equal(assistant.toolCalls?.[0]?.name, 'add_to_cart')
    assert.equal((assistant.toolCalls?.[0]?.arguments as Record<string, unknown>)['authorization'], REDACTED_VALUE)

    const [assistantRow] = await q<{ tool_calls: unknown }>('select tool_calls from messages where id = $1', [assistant.id])
    assert.ok(!JSON.stringify(assistantRow?.tool_calls).includes(rawToken))
    assert.ok(!JSON.stringify(assistantRow?.tool_calls).includes('raw-secret'))

    const [toolMessage] = await db
      .insert(schema.messages)
      .values({ conversationId: conversation.id, role: 'tool', content: '{"ok":true}', toolCallId: 'call_1' })
      .returning()
    assert.equal(toolMessage?.toolCallId, 'call_1')
    assert.equal(system?.content, 'You are Twiggy Genie.')
    assert.equal(userMessage?.role, 'user')

    const [emptyContent] = await db
      .insert(schema.messages)
      .values({ conversationId: conversation.id, role: 'assistant' })
      .returning()
    assert.equal(emptyContent?.content, '')

    await expectDbError(
      db.insert(schema.messages).values({ conversationId: conversation.id, role: 'tool', content: 'missing id' }),
      /messages_tool_role_requires_call_id_check/,
    )
    await expectDbError(
      db
        .insert(schema.messages)
        .values({ conversationId: conversation.id, role: 'assistant', content: 'x', toolCalls: { not: 'an array' } as never }),
      /messages_tool_calls_array_check/,
    )
    await expectDbError(
      db.insert(schema.messages).values({ conversationId: conversation.id, role: 'wizard' as never, content: 'x' }),
      /message_role/,
    )
    await expectDbError(
      db.insert(schema.conversations).values({ userId: randomUUID(), title: 'orphan' }),
      /conversations_user_id_users_id_fk/,
    )

    await db.delete(schema.conversations).where(eq(schema.conversations.id, conversation.id))
    assert.equal(
      (await q<{ count: number }>('select count(*)::int as count from messages where conversation_id = $1', [conversation.id]))[0]?.count,
      0,
    )

    const [secondConversation] = await db.insert(schema.conversations).values({ userId: user.id }).returning()
    assert.ok(secondConversation)
    await db.insert(schema.messages).values({ conversationId: secondConversation.id, role: 'user', content: 'hi' })
    await db.delete(schema.users).where(eq(schema.users.id, user.id))
    assert.equal(
      (await q<{ count: number }>('select count(*)::int as count from conversations where user_id = $1', [user.id]))[0]?.count,
      0,
    )
    assert.equal(
      (await q<{ count: number }>('select count(*)::int as count from messages where conversation_id = $1', [secondConversation.id]))[0]?.count,
      0,
    )
  })

  test('catalogue deletion cascades dishes and cart items while cart references restrict', async () => {
    const user = await createUser()
    const [restaurant] = await db
      .insert(schema.restaurants)
      .values({
        id: 'RTEST_DEL',
        name: 'Delete Kitchen',
        city: 'Pune',
        cuisine: 'Test',
        description: 'data',
        lat: 18.5,
        lng: 73.8,
        rating: '4.0',
        openHours: '10:00-23:00',
        isOpen: true,
        priceBand: 1,
      })
      .returning()
    assert.ok(restaurant)
    const [dish] = await db
      .insert(schema.dishes)
      .values({
        id: 'DTEST_DEL',
        restaurantId: restaurant.id,
        name: 'Delete Dish',
        vegType: 'veg',
        jainFriendly: false,
        spiceLevel: 1,
        allergens: [],
        price: '100.00',
        prepMinutes: 10,
        rating: '4.0',
      })
      .returning()
    assert.ok(dish)
    const [cart] = await db.insert(schema.carts).values({ userId: user.id, restaurantId: restaurant.id }).returning()
    assert.ok(cart)
    await db.insert(schema.cartItems).values({ cartId: cart.id, dishId: dish.id, quantity: 1 })

    await expectDbError(
      db.delete(schema.restaurants).where(eq(schema.restaurants.id, restaurant.id)),
      /carts_restaurant_id_restaurants_id_fk/,
    )
    await db.delete(schema.dishes).where(eq(schema.dishes.id, dish.id))
    assert.equal(
      (await q<{ count: number }>('select count(*)::int as count from cart_items where cart_id = $1', [cart.id]))[0]?.count,
      0,
    )
    assert.equal((await q<{ version: number }>('select version from carts where id = $1', [cart.id]))[0]?.version, 2)

    await expectDbError(
      db.delete(schema.restaurants).where(eq(schema.restaurants.id, restaurant.id)),
      /carts_restaurant_id_restaurants_id_fk/,
    )
    await db.delete(schema.carts).where(eq(schema.carts.id, cart.id))
    await db.delete(schema.restaurants).where(eq(schema.restaurants.id, restaurant.id))
    assert.equal(
      (await q<{ count: number }>('select count(*)::int as count from dishes where restaurant_id = $1', [restaurant.id]))[0]?.count,
      0,
    )
  })
})
