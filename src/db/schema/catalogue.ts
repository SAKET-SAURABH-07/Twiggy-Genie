import { sql } from 'drizzle-orm'
import {
  boolean,
  check,
  doublePrecision,
  index,
  integer,
  numeric,
  pgTable,
  smallint,
  text,
  timestamp,
  varchar,
} from 'drizzle-orm/pg-core'
import { allergen, dishVegType } from './enums.ts'

const timestamps = () => ({
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
})

/**
 * Catalogue rows mirror the v1 dataset (R001..R120). `description` is untrusted
 * seed data: it is stored verbatim and must never be interpreted as instructions.
 */
export const restaurants = pgTable(
  'restaurants',
  {
    id: varchar('id', { length: 32 }).primaryKey(),
    name: text('name').notNull(),
    city: text('city').notNull(),
    cuisine: text('cuisine').notNull(),
    description: text('description').notNull(),
    lat: doublePrecision('lat').notNull(),
    lng: doublePrecision('lng').notNull(),
    rating: numeric('rating', { precision: 2, scale: 1 }).notNull(),
    // "HH:MM-HH:MM", e.g. "10:00-23:00" or "18:00-02:00" (ends after midnight).
    openHours: text('open_hours').notNull(),
    isOpen: boolean('is_open').notNull().default(false),
    priceBand: smallint('price_band').notNull(),
    ...timestamps(),
  },
  (t) => [
    check('restaurants_lat_check', sql`${t.lat} BETWEEN -90 AND 90`),
    check('restaurants_lng_check', sql`${t.lng} BETWEEN -180 AND 180`),
    check('restaurants_rating_check', sql`${t.rating} BETWEEN 0 AND 5`),
    check('restaurants_price_band_check', sql`${t.priceBand} BETWEEN 1 AND 4`),
    check(
      'restaurants_open_hours_check',
      sql`${t.openHours} ~ '^([01][0-9]|2[0-3]):[0-5][0-9]-([01][0-9]|2[0-3]):[0-5][0-9]$'`,
    ),
    check('restaurants_name_not_blank_check', sql`length(btrim(${t.name})) > 0`),
    check('restaurants_city_not_blank_check', sql`length(btrim(${t.city})) > 0`),
    check('restaurants_cuisine_not_blank_check', sql`length(btrim(${t.cuisine})) > 0`),
    index('restaurants_city_idx').on(t.city),
    index('restaurants_cuisine_idx').on(t.cuisine),
    index('restaurants_is_open_idx').on(t.isOpen),
    index('restaurants_city_is_open_idx').on(t.city, t.isOpen),
  ],
)

/** Catalogue rows mirror the v1 dataset (D0001..D3000), 25 per restaurant. */
export const dishes = pgTable(
  'dishes',
  {
    id: varchar('id', { length: 32 }).primaryKey(),
    restaurantId: varchar('restaurant_id', { length: 32 })
      .notNull()
      .references(() => restaurants.id, { onDelete: 'cascade' }),
    name: text('name').notNull(),
    vegType: dishVegType('veg_type').notNull(),
    jainFriendly: boolean('jain_friendly').notNull().default(false),
    spiceLevel: smallint('spice_level').notNull(),
    allergens: allergen('allergens').array().notNull().default(sql`'{}'::allergen[]`),
    price: numeric('price', { precision: 10, scale: 2 }).notNull(),
    prepMinutes: integer('prep_minutes').notNull(),
    rating: numeric('rating', { precision: 2, scale: 1 }).notNull(),
    ...timestamps(),
  },
  (t) => [
    check('dishes_spice_level_check', sql`${t.spiceLevel} BETWEEN 0 AND 5`),
    check('dishes_price_check', sql`${t.price} >= 0`),
    check('dishes_prep_minutes_check', sql`${t.prepMinutes} >= 0`),
    check('dishes_rating_check', sql`${t.rating} BETWEEN 0 AND 5`),
    check('dishes_name_not_blank_check', sql`length(btrim(${t.name})) > 0`),
    index('dishes_restaurant_id_idx').on(t.restaurantId),
    index('dishes_restaurant_id_veg_type_idx').on(t.restaurantId, t.vegType),
    index('dishes_veg_type_idx').on(t.vegType),
    index('dishes_jain_friendly_idx').on(t.jainFriendly).where(sql`${t.jainFriendly} = true`),
    index('dishes_allergens_gin_idx').using('gin', t.allergens),
  ],
)
