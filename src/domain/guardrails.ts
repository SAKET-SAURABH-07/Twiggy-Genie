import { AppError, unprocessable } from './errors.ts'
export { DELIVERY_FEE_PAISE, HIGH_VALUE_THRESHOLD_PAISE, isHighValue } from './money.ts'

export const SUPPORTED_CITIES = [
  'Bengaluru',
  'Mumbai',
  'Delhi',
  'Hyderabad',
  'Chennai',
  'Pune',
] as const
export type SupportedCity = (typeof SUPPORTED_CITIES)[number]

/** Everyday alternative names people type; the dataset spelling stays canonical. */
const CITY_ALIASES: Record<string, SupportedCity> = {
  bangalore: 'Bengaluru',
  bombay: 'Mumbai',
  'new delhi': 'Delhi',
  madras: 'Chennai',
  poona: 'Pune',
}

/** Trims and maps a city name case-insensitively to its canonical dataset spelling. */
export function normalizeCity(value: unknown): SupportedCity | null {
  if (typeof value !== 'string') return null
  const trimmed = value.trim().toLowerCase()
  return SUPPORTED_CITIES.find((city) => city.toLowerCase() === trimmed) ?? CITY_ALIASES[trimmed] ?? null
}

/** Rejects unsupported cities with a controlled 422. */
export function requireSupportedCity(value: unknown): SupportedCity {
  const canonical = normalizeCity(value)
  if (!canonical) throw unprocessable('UNSUPPORTED_CITY', 'Unsupported city.')
  return canonical
}

export const SUPPORTED_DIETS = ['veg', 'eggetarian', 'nonveg', 'jain'] as const
export type DietaryPreference = (typeof SUPPORTED_DIETS)[number]

export const SUPPORTED_ALLERGENS = [
  'dairy',
  'egg',
  'gluten',
  'peanut',
  'shellfish',
  'soy',
  'tree_nut',
] as const
export type SupportedAllergen = (typeof SUPPORTED_ALLERGENS)[number]

const DIET_RANK: Record<DietaryPreference, number> = {
  nonveg: 0,
  eggetarian: 1,
  veg: 2,
  jain: 3,
}

/** Returns whichever diet is stricter, so a convenience filter can never loosen a saved preference. */
export function tightenDiet(saved: DietaryPreference, requested: DietaryPreference): DietaryPreference {
  return DIET_RANK[saved] >= DIET_RANK[requested] ? saved : requested
}

export type DishInfo = {
  vegType: string
  jainFriendly: boolean
  allergens: unknown
}

export type Restrictions = {
  diet: DietaryPreference
  allergens: string[]
}

export function isSupportedDiet(value: unknown): value is DietaryPreference {
  return typeof value === 'string' && (SUPPORTED_DIETS as readonly string[]).includes(value)
}

/** Exact dataset names only. Dish labels are checked with this, so a label such as "milk" counts as unverified. */
export function isSupportedAllergen(value: unknown): value is SupportedAllergen {
  return typeof value === 'string' && (SUPPORTED_ALLERGENS as readonly string[]).includes(value)
}

/**
 * Everyday words for what the dataset labels. The only such table: lists use it here, and anything that
 * reads allergies from chat must look words up through `allergensFor` too.
 *
 * A word may restrict more than it says, never less:
 * - The dataset has one label for all shellfish, so "prawns" also avoids crab.
 * - It cannot tell lactose intolerance from a milk-protein allergy, so "lactose" avoids all dairy.
 * Left out on purpose, and therefore refused:
 * - "fish" and "seafood": fish dishes carry no label, so `shellfish` alone would let them through.
 * - "bread": gluten-free bread exists, and a bread allergy may be to something else, such as yeast.
 */
const ALLERGEN_WORDS: Array<[words: string[], allergens: readonly SupportedAllergen[]]> = [
  [['peanut', 'peanuts', 'groundnut', 'groundnuts', 'moongfali', 'मूंगफली', 'मूँगफली'], ['peanut']],
  [['nut', 'nuts'], ['peanut', 'tree_nut']],
  [['tree nut', 'tree nuts', 'cashew', 'cashews', 'almond', 'almonds', 'walnut', 'walnuts', 'pistachio', 'pistachios', 'kaju', 'badam', 'काजू', 'बादाम'], ['tree_nut']],
  [['dairy', 'milk', 'lactose', 'doodh', 'cheese', 'paneer', 'butter', 'ghee', 'curd', 'dahi', 'दूध', 'दही'], ['dairy']],
  [['egg', 'eggs', 'anda', 'अंडा', 'अंडे'], ['egg']],
  [['soy', 'soya', 'soybean', 'soybeans', 'tofu'], ['soy']],
  [['gluten', 'wheat', 'maida', 'atta', 'मैदा', 'आटा'], ['gluten']],
  [['shellfish', 'prawn', 'prawns', 'shrimp', 'shrimps', 'crab', 'crabs', 'lobster', 'lobsters', 'jhinga', 'झींगा'], ['shellfish']],
]
const allergenKey = (term: string) => term.normalize('NFKC').toLowerCase().replace(/[\s_\p{Pd}]+/gu, ' ').trim()
const ALLERGENS_BY_WORD = new Map(ALLERGEN_WORDS.flatMap(([words, allergens]) => words.map((word) => [allergenKey(word), allergens] as const)))

/**
 * What one word or name means in the dataset's terms, or null when dishes cannot be checked for it.
 * The whole term must match: this never looks for words inside a sentence, so it cannot misread "no peanuts".
 */
export function allergensFor(term: string): readonly SupportedAllergen[] | null {
  return ALLERGENS_BY_WORD.get(allergenKey(term)) ?? null
}

/** The caller's own words, made safe to repeat in a message. */
const quotable = (term: string) => term.replace(/\p{C}+/gu, ' ').trim().slice(0, 40)

/**
 * Turns an allergen list into the dataset's names. One unsupported or malformed entry refuses the whole
 * list, so nothing is ever half-applied or treated as safe. The refusal names the caller's own entries,
 * but never those of a saved profile: a group friend's request can reach that check.
 */
export function normalizeSupportedAllergens(input: unknown, field = 'allergens'): string[] {
  if (!Array.isArray(input)) {
    throw unprocessable('INVALID_ALLERGENS', `${field} must be an array of supported allergen names.`)
  }
  const normalized: string[] = []
  const unsupported: string[] = []
  for (const value of input) {
    if (typeof value !== 'string') {
      throw unprocessable('INVALID_ALLERGENS', `${field} contains an invalid allergen.`)
    }
    const allergens = allergensFor(value)
    if (!allergens) unsupported.push(quotable(value))
    for (const allergen of allergens ?? []) if (!normalized.includes(allergen)) normalized.push(allergen)
  }
  if (unsupported.length > 0) {
    if (field.startsWith('profile.')) throw unprocessable('UNSUPPORTED_ALLERGEN', `${field} contains an unsupported allergen.`)
    const named = [...new Set(unsupported)].slice(0, 10)
    throw unprocessable(
      'UNSUPPORTED_ALLERGEN',
      `${field} contains ${named.length > 1 ? 'unsupported allergens' : 'an unsupported allergen'}: ${named.map((term) => `"${term}"`).join(', ')}. Dishes can't be checked for ${named.length > 1 ? 'them' : 'it'}, so this request was not carried out. Supported: ${SUPPORTED_ALLERGENS.join(', ')}.`,
      { unsupported: named, supported: [...SUPPORTED_ALLERGENS] },
    )
  }
  return normalized
}

/**
 * Resolves request filters against the saved profile. Requests may only tighten
 * the diet or add allergens; a looser diet is rejected with a controlled 422.
 */
export function resolveRestrictions(
  profile: { dietaryPreference: unknown; allergens: unknown },
  requested?: { diet?: unknown; allergens?: unknown },
): Restrictions {
  if (!isSupportedDiet(profile.dietaryPreference)) {
    throw unprocessable('PROFILE_RESTRICTIONS_INVALID', 'The saved dietary preference is invalid.')
  }
  if (profile.allergens === null || profile.allergens === undefined) {
    throw unprocessable('PROFILE_RESTRICTIONS_INVALID', 'The saved allergen list is missing or invalid.')
  }
  const savedAllergens = normalizeSupportedAllergens(profile.allergens, 'profile.allergens')
  const savedDiet = profile.dietaryPreference

  let effectiveDiet: DietaryPreference = savedDiet
  if (requested?.diet !== undefined && requested.diet !== null && requested.diet !== '') {
    if (!isSupportedDiet(requested.diet)) {
      throw unprocessable('INVALID_DIET', 'Unsupported dietary preference.')
    }
    if (DIET_RANK[requested.diet] < DIET_RANK[savedDiet]) {
      throw unprocessable(
        'DIET_RELAXATION_FORBIDDEN',
        'A request cannot be less restrictive than the saved dietary preference.',
      )
    }
    effectiveDiet = requested.diet
  }

  let requestedAllergens: string[] = []
  if (requested?.allergens !== undefined && requested.allergens !== null && requested.allergens !== '') {
    const raw = requested.allergens
    const list = typeof raw === 'string' ? raw.split(',') : raw
    requestedAllergens = normalizeSupportedAllergens(list, 'request.allergens')
  }

  const combined = new Set([...savedAllergens, ...requestedAllergens])
  return { diet: effectiveDiet, allergens: [...combined].sort() }
}

/**
 * Classic dietary compatibility. Dish metadata must be well formed; malformed
 * metadata fails closed.
 */
export function isDishAllowedByDiet(dish: DishInfo, preference: DietaryPreference): boolean {
  if (!dish || typeof dish !== 'object') return false
  const vegType = dish.vegType
  if (vegType !== 'veg' && vegType !== 'egg' && vegType !== 'nonveg') return false
  if (typeof dish.jainFriendly !== 'boolean') return false
  const allergens = Array.isArray(dish.allergens) ? (dish.allergens as unknown[]) : null
  const hasEggAllergen = allergens !== null && allergens.includes('egg')
  switch (preference) {
    case 'veg':
      return vegType === 'veg' && !hasEggAllergen
    case 'eggetarian':
      return vegType === 'veg' || vegType === 'egg'
    case 'nonveg':
      return true
    case 'jain':
      return vegType === 'veg' && dish.jainFriendly && !hasEggAllergen
    default:
      return false
  }
}

/**
 * Missing, non-array, non-string or unsupported allergen metadata is NOT treated
 * as allergen-free; it fails closed. An explicitly empty array is known safe.
 */
export function isDishAllergenDataVerified(dish: DishInfo): boolean {
  if (!dish || typeof dish !== 'object') return false
  if (!Array.isArray(dish.allergens)) return false
  return dish.allergens.every((value) => typeof value === 'string' && isSupportedAllergen(value))
}

export function isDishSafeByAllergens(dish: DishInfo, avoidAllergens: string[]): boolean {
  if (!isDishAllergenDataVerified(dish)) return false
  if (!Array.isArray(avoidAllergens)) return false
  const allergens = dish.allergens as string[]
  // Conflicting metadata fails closed: an egg dish contains egg even if its allergen list omits it.
  if (dish.vegType === 'egg' && avoidAllergens.includes('egg')) return false
  return !allergens.some((allergen) => avoidAllergens.includes(allergen))
}

export function isDishEligible(dish: DishInfo, restrictions: Restrictions): boolean {
  if (!isDishAllowedByDiet(dish, restrictions.diet)) return false
  return isDishSafeByAllergens(dish, restrictions.allergens)
}

export function assertSupportedAllergenList(list: unknown): string[] {
  if (!Array.isArray(list)) throw new AppError(400, 'INVALID_INPUT', 'allergens must be an array.')
  return normalizeSupportedAllergens(list)
}
