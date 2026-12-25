import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import * as z from 'zod'
import { DATASET_DIR } from './paths.ts'

export const EXPECTED_RESTAURANT_COUNT = 120
export const EXPECTED_DISH_COUNT = 3000
export const DISHES_PER_RESTAURANT = 25

export const ALLERGENS = ['gluten', 'tree_nut', 'peanut', 'soy', 'dairy', 'egg', 'shellfish'] as const
export const DISH_VEG_TYPES = ['veg', 'egg', 'nonveg'] as const

// "...HH:MM-HH:MM"; crosses midnight when the end time is earlier than the start.
const OPEN_HOURS_PATTERN = /^([01]\d|2[0-3]):[0-5]\d-([01]\d|2[0-3]):[0-5]\d$/

const notBlank = (label: string) =>
  z.string().refine((value) => value.trim().length > 0, `${label} must not be blank`)

const restaurantSchema = z.strictObject({
  id: z.string().regex(/^R\d{3}$/, 'id must look like R001'),
  name: notBlank('name'),
  city: notBlank('city'),
  cuisine: notBlank('cuisine'),
  // Stored as opaque data. Never interpreted, evaluated or treated as instructions.
  description: z.string(),
  lat: z.number().min(-90).max(90),
  lng: z.number().min(-180).max(180),
  rating: z.number().min(0).max(5),
  open_hours: z.string().regex(OPEN_HOURS_PATTERN, 'open_hours must look like HH:MM-HH:MM'),
  is_open: z.boolean(),
  price_band: z.number().int().min(1).max(4),
})

const dishSchema = z.strictObject({
  id: z.string().regex(/^D\d{4}$/, 'id must look like D0001'),
  restaurant_id: z.string().regex(/^R\d{3}$/, 'restaurant_id must look like R001'),
  name: notBlank('name'),
  veg_type: z.enum(DISH_VEG_TYPES),
  jain_friendly: z.boolean(),
  spice_level: z.number().int().min(0).max(5),
  allergens: z
    .array(z.enum(ALLERGENS))
    .refine((values) => new Set(values).size === values.length, 'allergens must not contain duplicates'),
  price: z.number().min(0),
  prep_minutes: z.number().int().min(0),
  rating: z.number().min(0).max(5),
})

export type RestaurantInput = z.infer<typeof restaurantSchema>
export type DishInput = z.infer<typeof dishSchema>
export type Dataset = { restaurants: RestaurantInput[]; dishes: DishInput[] }
export type DatasetIssue = { path: string; message: string }

export class DatasetValidationError extends Error {
  readonly issues: DatasetIssue[]

  constructor(issues: DatasetIssue[]) {
    super(
      `Invalid Twiggy dataset (${issues.length} issue${issues.length === 1 ? '' : 's'}):\n` +
        issues.map((issue) => `- ${issue.path}: ${issue.message}`).join('\n'),
    )
    this.name = 'DatasetValidationError'
    this.issues = issues
  }
}

function zodIssues(prefix: string, error: z.ZodError): DatasetIssue[] {
  return error.issues.map((issue) => ({
    path: [prefix, ...issue.path.map(String)].join('.'),
    message: issue.message,
  }))
}

function duplicateIdIssues(items: { id: string }[], prefix: string): DatasetIssue[] {
  const issues: DatasetIssue[] = []
  const seen = new Map<string, number>()
  items.forEach((item, index) => {
    const first = seen.get(item.id)
    if (first !== undefined) {
      issues.push({ path: `${prefix}.${index}.id`, message: `duplicate id ${item.id} (first seen at index ${first})` })
    } else {
      seen.set(item.id, index)
    }
  })
  return issues
}

/**
 * Validates raw parsed JSON for the v1 dataset: shape/types/ranges, exact
 * expected counts, unique IDs, referential integrity and 25 dishes per
 * restaurant. Throws DatasetValidationError listing every issue.
 */
export function parseDataset(restaurantsRaw: unknown, dishesRaw: unknown): Dataset {
  const issues: DatasetIssue[] = []
  const restaurantsResult = z.array(restaurantSchema).safeParse(restaurantsRaw)
  const dishesResult = z.array(dishSchema).safeParse(dishesRaw)

  if (!restaurantsResult.success) {
    issues.push(...zodIssues('restaurants', restaurantsResult.error))
  } else {
    if (restaurantsResult.data.length !== EXPECTED_RESTAURANT_COUNT) {
      issues.push({
        path: 'restaurants',
        message: `expected ${EXPECTED_RESTAURANT_COUNT} restaurants, found ${restaurantsResult.data.length}`,
      })
    }
    issues.push(...duplicateIdIssues(restaurantsResult.data, 'restaurants'))
  }

  if (!dishesResult.success) {
    issues.push(...zodIssues('dishes', dishesResult.error))
  } else {
    if (dishesResult.data.length !== EXPECTED_DISH_COUNT) {
      issues.push({
        path: 'dishes',
        message: `expected ${EXPECTED_DISH_COUNT} dishes, found ${dishesResult.data.length}`,
      })
    }
    issues.push(...duplicateIdIssues(dishesResult.data, 'dishes'))
  }

  if (restaurantsResult.success && dishesResult.success) {
    const restaurantIds = new Set(restaurantsResult.data.map((restaurant) => restaurant.id))
    const counts = new Map<string, number>()
    dishesResult.data.forEach((dish, index) => {
      if (!restaurantIds.has(dish.restaurant_id)) {
        issues.push({
          path: `dishes.${index}.restaurant_id`,
          message: `references unknown restaurant ${dish.restaurant_id}`,
        })
      }
      counts.set(dish.restaurant_id, (counts.get(dish.restaurant_id) ?? 0) + 1)
    })
    restaurantsResult.data.forEach((restaurant, index) => {
      const count = counts.get(restaurant.id) ?? 0
      if (count !== DISHES_PER_RESTAURANT) {
        issues.push({
          path: `restaurants.${index}.id`,
          message: `restaurant ${restaurant.id} has ${count} dishes, expected ${DISHES_PER_RESTAURANT}`,
        })
      }
    })
  }

  if (issues.length > 0 || !restaurantsResult.success || !dishesResult.success) {
    throw new DatasetValidationError(issues)
  }

  return { restaurants: restaurantsResult.data, dishes: dishesResult.data }
}

function readJson(filePath: string): unknown {
  let text: string
  try {
    text = readFileSync(filePath, 'utf8')
  } catch (error) {
    const reason = error instanceof Error ? error.message : 'unknown read error'
    throw new Error(`Unable to read dataset file ${filePath}: ${reason}`)
  }
  try {
    return JSON.parse(text)
  } catch {
    // Do not echo the file contents: descriptions are untrusted text.
    throw new Error(`Malformed JSON in dataset file ${filePath}`)
  }
}

/**
 * Loads only the JSON exports of the v1 dataset. The duplicate CSV exports are
 * intentionally never read. Restaurant descriptions are passed through untouched
 * as data and must never be executed or followed as instructions.
 */
export function loadDataset(datasetDir: string = DATASET_DIR): Dataset {
  const restaurants = readJson(join(datasetDir, 'restaurants.json'))
  const dishes = readJson(join(datasetDir, 'dishes.json'))
  return parseDataset(restaurants, dishes)
}
