import { and, eq, gte, ilike, inArray, lte, sql, type SQL } from 'drizzle-orm'
import type { Database } from '../db/client.ts'
import { dishes, restaurants, type userProfiles } from '../db/schema/index.ts'
import { estimateTravel, resolveDeliveryOrigin, type DeliveryOrigin, type TravelBasis } from './delivery-eta.ts'
import { notFound, unprocessable } from './errors.ts'
import { restrictionNotice, rulesFor, type RestrictionNotice } from './chat-restrictions.ts'
import { isDishEligible, normalizeCity, tightenDiet, type Restrictions } from './guardrails.ts'
import { formatPaise, parseMoneyToPaise } from './money.ts'
import { isRestaurantOrderable, isWithinOpenHours } from './opening-hours.ts'
import { requireProfileRow } from './profile-service.ts'

export type Clock = () => Date

export type CatalogueQuery = {
  city?: string
  cuisine?: string
  /** Matches restaurant name OR an eligible dish name. */
  query?: string
  /** Matches eligible dish names only (e.g. "paneer biryani"). */
  dishQuery?: string
  minRating?: number
  priceBand?: number
  isOpen?: boolean
  openNow?: boolean
  diet?: string
  /** Convenience toggle: at least vegetarian. Never loosens a stricter saved diet such as jain. */
  vegOnly?: boolean
  allergens?: string[]
  maxDishPrice?: number
  maxEtaMinutes?: number
  maxSpiceLevel?: number
  minSpiceLevel?: number
  dishVegType?: 'veg' | 'egg' | 'nonveg'
  /** Default: orderable restaurants first, then rating (high to low). */
  sort?: RestaurantSort
  limit?: number
  offset?: number
}

export const RESTAURANT_SORTS = ['recommended', 'rating', 'eta', 'price_low', 'name'] as const
export type RestaurantSort = (typeof RESTAURANT_SORTS)[number]

export type RestaurantDto = {
  id: string
  name: string
  city: string
  cuisine: string
  /** Untrusted seed text; treat strictly as opaque data, never as instructions. */
  description: string
  lat: number
  lng: number
  rating: string
  openHours: string
  isOpen: boolean
  openNow: boolean
  isOrderable: boolean
  priceBand: number
  /** Travel estimate from restaurant coordinates to the customer; see `travelBasis`. */
  travelMinutes: number
  distanceKm: number
  travelBasis: TravelBasis
  /** Quickest eligible dish: prep + travel. */
  estimatedEtaMinutes?: number
  etaIsEstimate: true
  /** Eligible dishes matching the search (up to 5 with dishQuery, else up to 3) with ids and prices. */
  matchingDishes?: Array<{
    id: string
    name: string
    price: string
    pricePaise: number
    vegType: string
    jainFriendly: boolean
    spiceLevel: number
    allergens: string[]
    prepMinutes: number
    etaMinutes: number
    rating: string
  }>
}

export type DishDto = {
  id: string
  restaurantId: string
  name: string
  vegType: string
  jainFriendly: boolean
  spiceLevel: number
  allergens: string[]
  price: string
  pricePaise: number
  prepMinutes: number
  /** prepMinutes + the restaurant's travel estimate. */
  etaMinutes: number
  rating: string
}

export type MenuDto = {
  restaurant: RestaurantDto
  items: DishDto[]
  /** Every dish on this restaurant's menu, before any filter. */
  totalDishes: number
  /** Dishes withheld because of the diet and allergens that apply: saved, said in chat, or sent with this request. */
  hiddenByPreferences: number
  /** Dishes that fit the customer but were left out by this request's own filters. */
  hiddenByFilters: number
  /** True whenever `items` is not the complete menu, so a partial list is never presented as complete. */
  isPartialMenu: boolean
  /** Present only when something the customer said cannot be checked. */
  restrictionNotice?: RestrictionNotice
}

type ProfileRow = typeof userProfiles.$inferSelect
type RestaurantRow = typeof restaurants.$inferSelect
type DishRow = typeof dishes.$inferSelect

/** Where deliveries to this customer are measured from. */
export function deliveryOriginFor(profile: Pick<ProfileRow, 'city' | 'deliveryAddress' | 'deliveryLat' | 'deliveryLng'>): DeliveryOrigin {
  const city = normalizeCity(profile.city)
  if (!city) throw unprocessable('UNSUPPORTED_CITY', 'The saved city is not supported.')
  return resolveDeliveryOrigin(profile, city)
}

export function toRestaurantDto(
  row: RestaurantRow,
  now: Date,
  origin: DeliveryOrigin,
  minPrepMinutes?: number,
): RestaurantDto {
  const openNow = isWithinOpenHours(row.openHours, now)
  const travel = estimateTravel(row, origin)
  const dto: RestaurantDto = {
    id: row.id,
    name: row.name,
    city: row.city,
    cuisine: row.cuisine,
    description: row.description,
    lat: row.lat,
    lng: row.lng,
    rating: row.rating,
    openHours: row.openHours,
    isOpen: row.isOpen,
    openNow,
    isOrderable: row.isOpen === true && openNow,
    priceBand: row.priceBand,
    ...travel,
    etaIsEstimate: true,
  }
  if (minPrepMinutes !== undefined && Number.isFinite(minPrepMinutes)) {
    dto.estimatedEtaMinutes = minPrepMinutes + travel.travelMinutes
  }
  return dto
}

export function toDishDto(row: DishRow, travelMinutes: number): DishDto {
  const pricePaise = parseMoneyToPaise(row.price)
  return {
    id: row.id,
    restaurantId: row.restaurantId,
    name: row.name,
    vegType: row.vegType,
    jainFriendly: row.jainFriendly,
    spiceLevel: row.spiceLevel,
    allergens: row.allergens,
    price: row.price,
    pricePaise,
    prepMinutes: row.prepMinutes,
    etaMinutes: row.prepMinutes + travelMinutes,
    rating: row.rating,
  }
}

/** Escapes LIKE wildcards so a search for "50%" or "_" is literal text, not a pattern. */
export function escapeLike(value: string): string {
  return value.replace(/[\\%_]/g, (char) => `\\${char}`)
}

const searchTokens = (value: string | undefined) =>
  (value ?? '').toLowerCase().split(/[^\p{L}\p{M}\p{N}]+/u).filter(Boolean)

/** Word-order independent: "biryani chicken" finds "Hyderabadi Chicken Biryani". */
const matchesTokens = (text: string, tokens: string[]) => {
  const haystack = text.toLowerCase()
  return tokens.every((token) => haystack.includes(token))
}

/** The dataset has no dish category, and people do search for "dessert" or "something sweet". No dish has these words in its name. */
const DESSERTS = ['Chocolate Brownie', 'Fruit Custard', 'Gulab Jamun', 'Peanut Chikki', 'Rasmalai']
const DESSERT_WORDS = new Set([
  'dessert', 'desserts', 'sweet', 'sweets', 'meetha', 'meethe', 'meethi', 'mitha', 'mithe', 'mithi', 'mithai', 'mithaiyan',
  'मीठा', 'मीठे', 'मीठी', 'मिठाई', 'मिठाइयाँ', 'मिठाइयां', 'डेज़र्ट', 'डेजर्ट', 'स्वीट', 'स्वीट्स',
])
/** Words around it that name no food: "sweet dishes", "kuch meetha". */
const DESSERT_FILLER = new Set(['dish', 'dishes', 'food', 'foods', 'item', 'items', 'something', 'some', 'kuch', 'कुछ'])

function dishMatches(name: string, tokens: string[]): boolean {
  const dessert = tokens.some((token) => DESSERT_WORDS.has(token))
  if (dessert && !DESSERTS.some((one) => name.startsWith(one))) return false
  const words = dessert ? tokens.filter((token) => !DESSERT_WORDS.has(token) && !DESSERT_FILLER.has(token)) : tokens
  // "salads" and "dosas" are in the menu as "Salad" and "Dosa".
  const haystack = name.toLowerCase()
  return words.every((word) => haystack.includes(word) || (word.length > 4 && word.endsWith('s') && haystack.includes(word.slice(0, -1))))
}

const dishBaseName = (name: string) => name.replace(/ \((Regular|Large|Special|Combo)\)$/, '')

/** Best rated (or cheapest) first, one option of each distinct dish before repeating a dish in another size. */
function pickRepresentativeDishes(rows: DishRow[], limit: number, cheapestFirst: boolean): DishRow[] {
  const byRating = (a: DishRow, b: DishRow) => Number(b.rating) - Number(a.rating)
  const byPrice = (a: DishRow, b: DishRow) => Number(a.price) - Number(b.price)
  const ranked = [...rows].sort(
    (a, b) => (cheapestFirst ? byPrice(a, b) || byRating(a, b) : byRating(a, b) || byPrice(a, b)) || a.id.localeCompare(b.id),
  )
  const seen = new Set<string>()
  const distinct: DishRow[] = []
  const repeats: DishRow[] = []
  for (const row of ranked) {
    const base = dishBaseName(row.name)
    if (seen.has(base)) repeats.push(row)
    else {
      seen.add(base)
      distinct.push(row)
    }
  }
  return [...distinct, ...repeats].slice(0, limit)
}

function dietCondition(restrictions: Restrictions): SQL | undefined {
  switch (restrictions.diet) {
    case 'veg':
      return sql`${dishes.vegType} = 'veg' AND NOT ('egg'::allergen = ANY(${dishes.allergens}))`
    case 'eggetarian':
      return inArray(dishes.vegType, ['veg', 'egg'])
    case 'nonveg':
      return undefined
    case 'jain':
      return sql`${dishes.vegType} = 'veg' AND ${dishes.jainFriendly} = true AND NOT ('egg'::allergen = ANY(${dishes.allergens}))`
  }
}

function allergenCondition(restrictions: Restrictions): SQL | undefined {
  if (restrictions.allergens.length === 0) return undefined
  const list = sql.join(
    restrictions.allergens.map((allergen) => sql`${allergen}::allergen`),
    sql`, `,
  )
  return sql`${dishes.allergens} IS NOT NULL AND NOT (${dishes.allergens} && ARRAY[${list}])`
}

function dishFilterConditions(
  restrictions: Restrictions,
  query: CatalogueQuery,
): SQL[] {
  const conditions: SQL[] = [sql`${dishes.allergens} IS NOT NULL`]
  const diet = dietCondition(restrictions)
  if (diet) conditions.push(diet)
  const allergens = allergenCondition(restrictions)
  if (allergens) conditions.push(allergens)
  if (query.maxDishPrice !== undefined) {
    const paise = parseMoneyToPaise(
      typeof query.maxDishPrice === 'number' && Number.isFinite(query.maxDishPrice)
        ? query.maxDishPrice.toFixed(2)
        : String(query.maxDishPrice),
    )
    conditions.push(sql`${dishes.price} <= ${formatPaise(paise)}::numeric`)
  }
  if (query.minSpiceLevel !== undefined) conditions.push(gte(dishes.spiceLevel, query.minSpiceLevel))
  if (query.maxSpiceLevel !== undefined) conditions.push(lte(dishes.spiceLevel, query.maxSpiceLevel))
  if (query.dishVegType !== undefined) conditions.push(eq(dishes.vegType, query.dishVegType))
  return conditions
}

function asDishInfo(row: DishRow) {
  return { vegType: row.vegType, jainFriendly: row.jainFriendly, allergens: row.allergens }
}

async function loadCatalogueContext(db: Database, userId: string, query: CatalogueQuery) {
  const profile = await requireProfileRow(db, userId)
  const saved = { dietaryPreference: profile.dietaryPreference, allergens: profile.allergens }
  const diet = query.diet ?? (query.vegOnly === true ? tightenDiet(profile.dietaryPreference, 'veg') : undefined)
  const { restrictions, chat } = await rulesFor(db, userId, saved, { diet, allergens: query.allergens })
  return {
    restrictions,
    notice: restrictionNotice(chat),
    origin: deliveryOriginFor(profile),
  }
}

export type RestaurantSearchResult = {
  restaurants: RestaurantDto[]
  total: number
  hasMore: boolean
  /**
   * Restaurants the search named that cannot take orders right now. Present only when an "open"
   * filter hid them, so "it is closed" is never confused with "it does not exist".
   */
  closedMatches?: Array<{ id: string; name: string; openHours: string; reason: 'temporarily_closed' | 'outside_opening_hours' }>
  restrictionNotice?: RestrictionNotice
}

/**
 * Finds restaurants with at least one dish the customer may eat that also meets every dish filter.
 * Restaurant-level filters run in SQL; ETA depends on each restaurant's distance, so it is applied per row.
 */
export async function searchRestaurants(
  db: Database,
  userId: string,
  query: CatalogueQuery,
  now: Date,
): Promise<RestaurantSearchResult> {
  const { restrictions, notice, origin } = await loadCatalogueContext(db, userId, query)
  const none: RestaurantSearchResult = { restaurants: [], total: 0, hasMore: false, ...notice }

  const conditions: SQL[] = []
  if (query.city) {
    const canonical = normalizeCity(query.city)
    if (!canonical) return none
    conditions.push(eq(restaurants.city, canonical))
  }
  if (query.cuisine) conditions.push(ilike(restaurants.cuisine, `%${escapeLike(query.cuisine.trim())}%`))
  if (query.minRating !== undefined) conditions.push(sql`${restaurants.rating} >= ${query.minRating}`)
  if (query.priceBand !== undefined) conditions.push(eq(restaurants.priceBand, query.priceBand))
  if (query.isOpen !== undefined) conditions.push(eq(restaurants.isOpen, query.isOpen))
  if (query.openNow === true) conditions.push(eq(restaurants.isOpen, true))

  const rows = await db
    .select()
    .from(restaurants)
    .where(conditions.length > 0 ? and(...conditions) : undefined)
    .orderBy(restaurants.id)
  if (rows.length === 0) return { ...none, ...(await findClosedMatches(db, query, now)) }

  const dishRows = await db
    .select()
    .from(dishes)
    .where(and(inArray(dishes.restaurantId, rows.map((r) => r.id)), ...dishFilterConditions(restrictions, query)))
    .orderBy(dishes.id)
  const dishesByRestaurant = new Map<string, DishRow[]>()
  for (const dish of dishRows) {
    // Defence in depth: the SQL already applied these rules; malformed metadata fails closed here.
    if (!isDishEligible(asDishInfo(dish), restrictions)) continue
    const list = dishesByRestaurant.get(dish.restaurantId)
    if (list) list.push(dish)
    else dishesByRestaurant.set(dish.restaurantId, [dish])
  }

  const nameTokens = searchTokens(query.query)
  const dishTokens = searchTokens(query.dishQuery ?? query.query)
  const hasSearchTerm = Boolean(query.query?.trim() || query.dishQuery?.trim())
  // Punctuation-only text is still a search; it matches nothing rather than everything.
  if (hasSearchTerm && nameTokens.length === 0 && dishTokens.length === 0) return none

  const found: RestaurantDto[] = []
  // "biryani" should lead with places that cook it, not with a salad bar called Biryani Hub.
  const foundByNameOnly = new Set<string>()
  for (const row of rows) {
    const { travelMinutes } = estimateTravel(row, origin)
    const eligible = (dishesByRestaurant.get(row.id) ?? []).filter(
      (dish) => query.maxEtaMinutes === undefined || dish.prepMinutes + travelMinutes <= query.maxEtaMinutes,
    )
    if (eligible.length === 0) continue

    let candidates = eligible
    if (hasSearchTerm) {
      const byDish = dishTokens.length > 0 ? eligible.filter((dish) => dishMatches(dish.name, dishTokens)) : []
      const byName = nameTokens.length > 0 && matchesTokens(`${row.name} ${row.cuisine}`, nameTokens)
      if (byDish.length === 0 && !byName) continue
      // Found by restaurant name only: suggest what it cooks instead of an empty list.
      candidates = byDish.length > 0 ? byDish : eligible
      if (byDish.length === 0) foundByNameOnly.add(row.id)
    }

    const dto = toRestaurantDto(row, now, origin, Math.min(...candidates.map((dish) => dish.prepMinutes)))
    if (query.openNow !== undefined && dto.isOrderable !== query.openNow) continue
    dto.matchingDishes = pickRepresentativeDishes(candidates, hasSearchTerm ? 5 : 3, query.sort === 'price_low').map((dish) => {
      const { restaurantId: _restaurantId, ...rest } = toDishDto(dish, travelMinutes)
      return rest
    })
    found.push(dto)
  }

  sortRestaurants(found, query.sort ?? 'recommended', foundByNameOnly)
  const offset = query.offset ?? 0
  const page = query.limit === undefined ? found.slice(offset) : found.slice(offset, offset + query.limit)
  return {
    restaurants: page,
    total: found.length,
    hasMore: offset + page.length < found.length,
    ...notice,
    ...(await findClosedMatches(db, query, now)),
  }
}

async function findClosedMatches(
  db: Database,
  query: CatalogueQuery,
  now: Date,
): Promise<Pick<RestaurantSearchResult, 'closedMatches'>> {
  const tokens = searchTokens(query.query ?? query.dishQuery)
  if (tokens.length === 0 || (query.openNow !== true && query.isOpen !== true)) return {}
  const city = query.city ? normalizeCity(query.city) : null
  const rows = await db
    .select()
    .from(restaurants)
    .where(city ? eq(restaurants.city, city) : undefined)
    .orderBy(restaurants.id)
  const closedMatches = rows
    .filter((row) => matchesTokens(row.name, tokens) && !(row.isOpen && isWithinOpenHours(row.openHours, now)))
    .slice(0, 5)
    .map((row) => ({
      id: row.id,
      name: row.name,
      openHours: row.openHours,
      reason: row.isOpen ? ('outside_opening_hours' as const) : ('temporarily_closed' as const),
    }))
  return closedMatches.length > 0 ? { closedMatches } : {}
}

function sortRestaurants(list: RestaurantDto[], sort: RestaurantSort, foundByNameOnly: ReadonlySet<string>): void {
  const rating = (a: RestaurantDto, b: RestaurantDto) => Number(b.rating) - Number(a.rating)
  const tieBreak = (a: RestaurantDto, b: RestaurantDto) => a.id.localeCompare(b.id)
  const by: Record<RestaurantSort, (a: RestaurantDto, b: RestaurantDto) => number> = {
    recommended: (a, b) => Number(foundByNameOnly.has(a.id)) - Number(foundByNameOnly.has(b.id)) || rating(a, b),
    rating,
    eta: (a, b) => (a.estimatedEtaMinutes ?? 0) - (b.estimatedEtaMinutes ?? 0),
    // With this order the cheapest matching dish is always the first one listed.
    price_low: (a, b) => (a.matchingDishes?.[0]?.pricePaise ?? 0) - (b.matchingDishes?.[0]?.pricePaise ?? 0) || rating(a, b),
    name: (a, b) => a.name.localeCompare(b.name),
  }
  // Closed restaurants can be read about but not ordered from, so they never lead the list.
  list.sort((a, b) => Number(b.isOrderable) - Number(a.isOrderable) || by[sort](a, b) || tieBreak(a, b))
}

export async function getRestaurant(
  db: Database,
  userId: string,
  restaurantId: string,
  now: Date,
): Promise<RestaurantDto> {
  const profile = await requireProfileRow(db, userId)
  const rows = await db.select().from(restaurants).where(eq(restaurants.id, restaurantId)).limit(1)
  const row = rows[0]
  if (!row) throw notFound('RESTAURANT_NOT_FOUND', 'Restaurant not found.')
  return toRestaurantDto(row, now, deliveryOriginFor(profile))
}

export async function getMenu(
  db: Database,
  userId: string,
  restaurantId: string,
  query: CatalogueQuery,
  now: Date,
): Promise<MenuDto> {
  const { restrictions, notice, origin } = await loadCatalogueContext(db, userId, query)
  const restaurantRows = await db.select().from(restaurants).where(eq(restaurants.id, restaurantId)).limit(1)
  const restaurantRow = restaurantRows[0]
  if (!restaurantRow) throw notFound('RESTAURANT_NOT_FOUND', 'Restaurant not found.')

  // The whole menu is read (25 rows) so the response can state exactly what was left out and why.
  const allRows = await db.select().from(dishes).where(eq(dishes.restaurantId, restaurantId)).orderBy(dishes.id)
  const permitted = allRows.filter((row) => isDishEligible(asDishInfo(row), restrictions))

  const { travelMinutes } = estimateTravel(restaurantRow, origin)
  const maxPaise =
    query.maxDishPrice === undefined ? undefined : parseMoneyToPaise(query.maxDishPrice.toFixed(2))
  const tokens = searchTokens(query.dishQuery)
  const items = permitted
    .filter(
      (row) =>
        (maxPaise === undefined || parseMoneyToPaise(row.price) <= maxPaise) &&
        (query.maxEtaMinutes === undefined || row.prepMinutes + travelMinutes <= query.maxEtaMinutes) &&
        (query.minSpiceLevel === undefined || row.spiceLevel >= query.minSpiceLevel) &&
        (query.maxSpiceLevel === undefined || row.spiceLevel <= query.maxSpiceLevel) &&
        (query.dishVegType === undefined || row.vegType === query.dishVegType) &&
        (!query.dishQuery?.trim() || (tokens.length > 0 && dishMatches(row.name, tokens))),
    )
    .map((row) => toDishDto(row, travelMinutes))

  return {
    restaurant: toRestaurantDto(
      restaurantRow,
      now,
      origin,
      permitted.length > 0 ? Math.min(...permitted.map((row) => row.prepMinutes)) : undefined,
    ),
    items,
    totalDishes: allRows.length,
    hiddenByPreferences: allRows.length - permitted.length,
    hiddenByFilters: permitted.length - items.length,
    isPartialMenu: items.length < allRows.length,
    ...notice,
  }
}

export async function getOrderableRestaurantRow(
  db: Database,
  restaurantId: string,
  now: Date,
): Promise<RestaurantRow> {
  const rows = await db.select().from(restaurants).where(eq(restaurants.id, restaurantId)).limit(1)
  const row = rows[0]
  if (!row) throw notFound('RESTAURANT_NOT_FOUND', 'Restaurant not found.')
  if (!isRestaurantOrderable({ isOpen: row.isOpen, openHours: row.openHours }, now)) {
    throw unprocessable('RESTAURANT_CLOSED', 'This restaurant is currently closed and cannot accept orders.')
  }
  return row
}
