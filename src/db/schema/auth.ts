import { sql } from 'drizzle-orm'
import { check, doublePrecision, index, numeric, pgTable, text, timestamp, uuid, varchar } from 'drizzle-orm/pg-core'
import { dietaryPreference } from './enums.ts'

const timestamps = () => ({
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
})

export const users = pgTable(
  'users',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    email: text('email').notNull().unique('users_email_unique'),
    // Versioned, self-describing scrypt hash. Never plaintext, never returned.
    passwordHash: text('password_hash'),
    ...timestamps(),
  },
  (t) => [
    check('users_email_lowercase_check', sql`${t.email} = lower(${t.email})`),
    check('users_email_format_check', sql`${t.email} ~ '^[^@[:space:]]+@[^@[:space:]]+[.][^@[:space:]]+$'`),
    check('users_email_length_check', sql`char_length(${t.email}) <= 320`),
  ],
)

export const userProfiles = pgTable(
  'user_profiles',
  {
    userId: uuid('user_id')
      .primaryKey()
      .references(() => users.id, { onDelete: 'cascade' }),
    name: text('name').notNull(),
    deliveryAddress: text('delivery_address').notNull(),
    city: text('city').notNull(),
    dietaryPreference: dietaryPreference('dietary_preference').notNull(),
    // Free-form text so users can report allergens outside the dataset vocabulary.
    allergens: text('allergens').array().notNull().default(sql`'{}'::text[]`),
    defaultBudget: numeric('default_budget', { precision: 10, scale: 2 }),
    // Optional customer coordinates for distance-based travel time. Both or neither.
    deliveryLat: doublePrecision('delivery_lat'),
    deliveryLng: doublePrecision('delivery_lng'),
    ...timestamps(),
  },
  (t) => [
    check('user_profiles_name_not_blank_check', sql`length(btrim(${t.name})) > 0`),
    check('user_profiles_delivery_address_not_blank_check', sql`length(btrim(${t.deliveryAddress})) > 0`),
    check('user_profiles_city_not_blank_check', sql`length(btrim(${t.city})) > 0`),
    check(
      'user_profiles_default_budget_check',
      sql`${t.defaultBudget} IS NULL OR ${t.defaultBudget} >= 0`,
    ),
    check(
      'user_profiles_delivery_location_check',
      sql`(${t.deliveryLat} IS NULL AND ${t.deliveryLng} IS NULL) OR (${t.deliveryLat} IS NOT NULL AND ${t.deliveryLng} IS NOT NULL AND ${t.deliveryLat} BETWEEN -90 AND 90 AND ${t.deliveryLng} BETWEEN -180 AND 180)`,
    ),
  ],
)

/**
 * Only the SHA-256 hex digest of a bearer token is stored (the same format as
 * `hashToken` in `src/domain/auth.ts`). Raw tokens never belong in the database.
 */
export const authTokens = pgTable(
  'auth_tokens',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    tokenHash: varchar('token_hash', { length: 64 }).notNull().unique('auth_tokens_token_hash_unique'),
    label: text('label'),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    revokedAt: timestamp('revoked_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    check('auth_tokens_token_hash_check', sql`${t.tokenHash} ~ '^[0-9a-f]{64}$'`),
    check('auth_tokens_label_not_blank_check', sql`${t.label} IS NULL OR length(btrim(${t.label})) > 0`),
    index('auth_tokens_user_id_idx').on(t.userId),
    index('auth_tokens_expires_at_idx').on(t.expiresAt),
  ],
)
