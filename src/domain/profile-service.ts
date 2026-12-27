import { eq } from 'drizzle-orm'
import type { Database, DatabaseTransaction } from '../db/client.ts'
import { userProfiles, users } from '../db/schema/index.ts'
import { AppError, notFound } from './errors.ts'
import { areaInAddress } from './delivery-areas.ts'
import { isPlausibleDeliveryPoint, type GeoPoint } from './delivery-eta.ts'
import { isSupportedDiet, normalizeCity, normalizeSupportedAllergens, requireSupportedCity } from './guardrails.ts'
import { parseMoneyToPaise } from './money.ts'

export type ProfileDto = {
  userId: string
  name: string
  deliveryAddress: string
  city: string
  dietaryPreference: string
  allergens: string[]
  defaultBudget: string | null
  /** Saved coordinates used for travel time; null means the area below, or else the city centre. */
  deliveryLocation: GeoPoint | null
  /** The known area named in the typed address, if any. */
  deliveryArea: string | null
}

export type ProfileUpdateInput = {
  name?: string
  deliveryAddress?: string
  city?: string
  dietaryPreference?: string
  allergens?: string[]
  defaultBudget?: number | null
  deliveryLocation?: GeoPoint | null
}

type DbLike = Database | DatabaseTransaction

function toProfileDto(row: typeof userProfiles.$inferSelect): ProfileDto {
  const city = normalizeCity(row.city)
  return {
    userId: row.userId,
    name: row.name,
    deliveryAddress: row.deliveryAddress,
    city: row.city,
    dietaryPreference: row.dietaryPreference,
    allergens: row.allergens,
    defaultBudget: row.defaultBudget,
    deliveryLocation:
      row.deliveryLat !== null && row.deliveryLng !== null ? { lat: row.deliveryLat, lng: row.deliveryLng } : null,
    deliveryArea: city ? (areaInAddress(row.deliveryAddress, city)?.name ?? null) : null,
  }
}

export async function getProfileRow(db: DbLike, userId: string) {
  const rows = await db.select().from(userProfiles).where(eq(userProfiles.userId, userId)).limit(1)
  return rows[0] ?? null
}

export async function getProfile(db: DbLike, userId: string): Promise<ProfileDto> {
  const row = await getProfileRow(db, userId)
  if (!row) throw notFound('PROFILE_NOT_FOUND', 'Profile not found.')
  return toProfileDto(row)
}

/** Profile plus the account email for /api/auth/me style responses. */
export async function getAccount(db: DbLike, userId: string) {
  const [userRows, profile] = await Promise.all([
    db.select({ id: users.id, email: users.email }).from(users).where(eq(users.id, userId)).limit(1),
    getProfileRow(db, userId),
  ])
  const user = userRows[0]
  if (!user) throw notFound('USER_NOT_FOUND', 'User not found.')
  return {
    user: { id: user.id, email: user.email },
    profile: profile ? toProfileDto(profile) : null,
  }
}

export async function requireProfileRow(db: DbLike, userId: string) {
  const row = await getProfileRow(db, userId)
  if (!row) throw new AppError(422, 'PROFILE_REQUIRED', 'A complete user profile is required.')
  return row
}

/**
 * Updates a profile in one transaction. The database trigger
 * `user_profiles_invalidate_confirmations` deletes the user's unconsumed
 * confirmations (and cascaded approvals) when a security-relevant field changes.
 */
export async function updateProfile(db: Database, userId: string, input: ProfileUpdateInput): Promise<ProfileDto> {
  const updates: Partial<typeof userProfiles.$inferInsert> = {}
  if (input.name !== undefined) {
    const trimmed = input.name.trim()
    if (!trimmed) throw new AppError(400, 'INVALID_INPUT', 'Name must not be blank.')
    updates.name = trimmed
  }
  if (input.deliveryAddress !== undefined) {
    const trimmed = input.deliveryAddress.trim()
    if (!trimmed) throw new AppError(400, 'INVALID_INPUT', 'Delivery address must not be blank.')
    updates.deliveryAddress = trimmed
  }
  if (input.city !== undefined) updates.city = requireSupportedCity(input.city)
  if (input.dietaryPreference !== undefined) {
    if (!isSupportedDiet(input.dietaryPreference)) {
      throw new AppError(422, 'INVALID_DIET', 'Unsupported dietary preference.')
    }
    updates.dietaryPreference = input.dietaryPreference
  }
  if (input.allergens !== undefined) {
    updates.allergens = normalizeSupportedAllergens(input.allergens)
  }
  if (input.defaultBudget !== undefined) {
    if (input.defaultBudget === null) {
      updates.defaultBudget = null
    } else if (!Number.isFinite(input.defaultBudget) || input.defaultBudget <= 0 || input.defaultBudget > 100000) {
      throw new AppError(422, 'INVALID_BUDGET', 'Budget must be a positive amount within a sensible limit.')
    } else {
      updates.defaultBudget = input.defaultBudget.toFixed(2)
    }
  }

  return await db.transaction(async (tx) => {
    const [current] = await tx.select().from(userProfiles).where(eq(userProfiles.userId, userId)).for('update')
    if (!current) throw notFound('PROFILE_NOT_FOUND', 'Profile not found.')
    const city = requireSupportedCity(updates.city ?? current.city)
    if (input.deliveryLocation !== undefined) {
      if (input.deliveryLocation !== null && !isPlausibleDeliveryPoint(input.deliveryLocation, city)) {
        throw new AppError(422, 'LOCATION_OUTSIDE_CITY', `That location is not in or near ${city}.`)
      }
      updates.deliveryLat = input.deliveryLocation?.lat ?? null
      updates.deliveryLng = input.deliveryLocation?.lng ?? null
    } else if (
      (updates.city !== undefined && updates.city !== current.city) ||
      (updates.deliveryAddress !== undefined && updates.deliveryAddress !== current.deliveryAddress)
    ) {
      // Old coordinates belong to the old address; keeping them would give a confident wrong ETA.
      updates.deliveryLat = null
      updates.deliveryLng = null
    }
    if (Object.keys(updates).length > 0) {
      updates.updatedAt = new Date()
      await tx.update(userProfiles).set(updates).where(eq(userProfiles.userId, userId))
    }
    const row = await getProfileRow(tx, userId)
    if (!row) throw notFound('PROFILE_NOT_FOUND', 'Profile not found.')
    return toProfileDto(row)
  })
}

export { parseMoneyToPaise }
