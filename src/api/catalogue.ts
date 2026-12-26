import { Hono } from 'hono'
import type { Database } from '../db/client.ts'
import type { TokenVerifier } from '../domain/auth.ts'
import {
  getMenu,
  getRestaurant,
  RESTAURANT_SORTS,
  searchRestaurants,
  type CatalogueQuery,
  type RestaurantSort,
} from '../domain/catalogue-service.ts'
import { invalidInput } from '../domain/errors.ts'
import { requireProfileRow } from '../domain/profile-service.ts'
import { requireDbPrincipal, runRoute } from './http.ts'

function parseOptionalNumber(raw: string | undefined, name: string): number | undefined {
  if (raw === undefined || raw.trim() === '') return undefined
  const num = Number(raw)
  if (!Number.isFinite(num)) throw invalidInput(`Query parameter "${name}" must be a valid number.`)
  return num
}

function parseOptionalInteger(raw: string | undefined, name: string, min: number, max: number): number | undefined {
  const num = parseOptionalNumber(raw, name)
  if (num === undefined) return undefined
  if (!Number.isInteger(num) || num < min || num > max) {
    throw invalidInput(`Query parameter "${name}" must be an integer between ${min} and ${max}.`)
  }
  return num
}

function parseOptionalBoolean(raw: string | undefined, name: string): boolean | undefined {
  if (raw === undefined || raw.trim() === '') return undefined
  if (raw === 'true' || raw === '1') return true
  if (raw === 'false' || raw === '0') return false
  throw invalidInput(`Query parameter "${name}" must be true or false.`)
}

function parseCatalogueQuery(url: string): CatalogueQuery {
  const params = new URL(url).searchParams
  const allergensRaw = params.get('allergens') ?? undefined
  const dishVegTypeRaw = params.get('dishVegType') ?? params.get('veg_type') ?? undefined
  if (dishVegTypeRaw !== undefined && dishVegTypeRaw !== 'veg' && dishVegTypeRaw !== 'egg' && dishVegTypeRaw !== 'nonveg') {
    throw invalidInput('Query parameter "dishVegType" must be veg, egg, or nonveg.')
  }
  const sortRaw = params.get('sort') ?? undefined
  if (sortRaw !== undefined && !(RESTAURANT_SORTS as readonly string[]).includes(sortRaw)) {
    throw invalidInput(`Query parameter "sort" must be one of: ${RESTAURANT_SORTS.join(', ')}.`)
  }
  const vegOnly = parseOptionalBoolean(params.get('vegOnly') ?? params.get('vegetarian') ?? params.get('veg') ?? undefined, 'vegOnly')
  /** The first of these names that was sent. */
  const first = (...names: string[]) => names.map((name) => params.get(name)).find((value) => value !== null) ?? undefined

  return {
    city: params.get('city') ?? undefined,
    cuisine: params.get('cuisine') ?? undefined,
    query: params.get('query') ?? params.get('q') ?? undefined,
    dishQuery: params.get('dishQuery') ?? params.get('dish_query') ?? undefined,
    minRating: parseOptionalNumber(first('minRating', 'min_rating', 'rating'), 'minRating'),
    priceBand: parseOptionalInteger(params.get('priceBand') ?? params.get('price_band') ?? undefined, 'priceBand', 1, 4),
    isOpen: parseOptionalBoolean(params.get('isOpen') ?? params.get('is_open') ?? undefined, 'isOpen'),
    openNow: parseOptionalBoolean(params.get('openNow') ?? params.get('open_now') ?? undefined, 'openNow'),
    diet: params.get('diet') ?? undefined,
    vegOnly,
    allergens: allergensRaw ? allergensRaw.split(',').map((s) => s.trim()).filter(Boolean) : undefined,
    maxDishPrice: parseOptionalNumber(first('maxDishPrice', 'max_price', 'maxPrice', 'price'), 'maxDishPrice'),
    maxEtaMinutes: parseOptionalNumber(first('maxEtaMinutes', 'max_eta', 'maxEta', 'eta'), 'maxEtaMinutes'),
    minSpiceLevel: parseOptionalInteger(params.get('minSpiceLevel') ?? params.get('min_spice') ?? undefined, 'minSpiceLevel', 0, 5),
    maxSpiceLevel: parseOptionalInteger(params.get('maxSpiceLevel') ?? params.get('max_spice') ?? undefined, 'maxSpiceLevel', 0, 5),
    dishVegType: dishVegTypeRaw,
    sort: sortRaw as RestaurantSort | undefined,
    limit: parseOptionalInteger(params.get('limit') ?? undefined, 'limit', 1, 200),
    offset: parseOptionalInteger(params.get('offset') ?? undefined, 'offset', 0, 10_000),
  }
}

export function createCatalogueRoutes(
  db: Database,
  verify: TokenVerifier,
  clock: () => Date = () => new Date(),
) {
  const app = new Hono()

  app.get('/restaurants', async (c) =>
    runRoute(c, async () => {
      const principal = await requireDbPrincipal(c, verify)
      if (principal instanceof Response) return principal
      const query = parseCatalogueQuery(c.req.url)
      // As over MCP: without a city the search is the customer's own, the only one they can order in.
      const city = query.city ?? (await requireProfileRow(db, principal.userId)).city
      const result = await searchRestaurants(db, principal.userId, { ...query, city }, clock())
      return c.json(result, 200)
    }),
  )

  app.get('/restaurants/:id', async (c) =>
    runRoute(c, async () => {
      const principal = await requireDbPrincipal(c, verify)
      if (principal instanceof Response) return principal
      const restaurant = await getRestaurant(db, principal.userId, c.req.param('id'), clock())
      return c.json({ restaurant }, 200)
    }),
  )

  app.get('/restaurants/:id/menu', async (c) =>
    runRoute(c, async () => {
      const principal = await requireDbPrincipal(c, verify)
      if (principal instanceof Response) return principal
      const query = parseCatalogueQuery(c.req.url)
      const menu = await getMenu(db, principal.userId, c.req.param('id'), query, clock())
      return c.json(menu, 200)
    }),
  )

  return app
}
