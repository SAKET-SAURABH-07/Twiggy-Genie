import { randomUUID } from 'node:crypto'
import { eq } from 'drizzle-orm'
import type { Database } from '../db/client.ts'
import { authTokens, userProfiles, users } from '../db/schema/index.ts'
import { hashToken, mintToken } from './auth.ts'
import { AppError, conflict, isUniqueViolation, notFound, unauthenticated } from './errors.ts'
import {
  SUPPORTED_CITIES,
  normalizeSupportedAllergens,
  requireSupportedCity,
  isSupportedDiet,
} from './guardrails.ts'
import { DUMMY_PASSWORD_HASH, hashPassword, verifyPassword } from './password.ts'

export const DATASET_CITIES = SUPPORTED_CITIES

export const TOKEN_TTL_DAYS = 7

export type SignupInput = {
  email: string
  password: string
  name: string
  deliveryAddress: string
  city: string
  dietaryPreference: string
  allergens: string[]
  defaultBudget?: number | null
}

export type LoginInput = { email: string; password: string }

export type EvalTokenInput = {
  diet: string
  allergens: string[]
  city: string
  budget?: number | null
}

function normalizeEmail(email: string): string {
  return email.trim().toLowerCase()
}

async function issueToken(
  db: Database,
  userId: string,
): Promise<string> {
  const { token, record } = mintToken(userId, TOKEN_TTL_DAYS)
  await db.insert(authTokens).values({
    userId,
    tokenHash: record.token_hash,
    expiresAt: new Date(record.expires_at),
    label: 'bearer',
  })
  return token
}

function normalizeBudget(value: number | null | undefined): string | null {
  if (value === undefined || value === null) return null
  if (!Number.isFinite(value) || value <= 0 || value > 100000) {
    throw new AppError(422, 'INVALID_BUDGET', 'Budget must be a positive amount within a sensible limit.')
  }
  return value.toFixed(2)
}

export async function signup(db: Database, input: SignupInput): Promise<{ token: string }> {
  const email = normalizeEmail(input.email)
  if (!isSupportedDiet(input.dietaryPreference)) {
    throw new AppError(422, 'INVALID_DIET', 'Unsupported dietary preference.')
  }
  const diet = input.dietaryPreference
  const allergens = normalizeSupportedAllergens(input.allergens)
  const city = requireSupportedCity(input.city)
  const defaultBudget = normalizeBudget(input.defaultBudget)

  const passwordHash = await hashPassword(input.password)
  try {
    return await db.transaction(async (tx) => {
      const existing = await tx.select({ id: users.id }).from(users).where(eq(users.email, email)).limit(1)
      if (existing.length > 0) {
        throw conflict('EMAIL_EXISTS', 'An account with this email already exists.')
      }
      const inserted = await tx
        .insert(users)
        .values({ email, passwordHash })
        .returning({ id: users.id })
      const user = inserted[0]
      if (!user) throw new Error('User insert returned no row')
      await tx.insert(userProfiles).values({
        userId: user.id,
        name: input.name.trim(),
        deliveryAddress: input.deliveryAddress.trim(),
        city,
        dietaryPreference: diet,
        allergens,
        defaultBudget,
      })
      const token = await issueToken(tx as unknown as Database, user.id)
      return { token }
    })
  } catch (error) {
    if (isUniqueViolation(error)) {
      throw conflict('EMAIL_EXISTS', 'An account with this email already exists.')
    }
    throw error
  }
}

export async function login(db: Database, input: LoginInput): Promise<{ token: string }> {
  const email = normalizeEmail(input.email)
  const rows = await db
    .select({ id: users.id, passwordHash: users.passwordHash })
    .from(users)
    .where(eq(users.email, email))
    .limit(1)
  const user = rows[0]
  if (!user || !user.passwordHash) {
    // Always run a real scrypt derivation with valid parameter/salt/hash lengths
    // so unknown accounts do not return faster than valid accounts.
    await verifyPassword(input.password, DUMMY_PASSWORD_HASH)
    throw unauthenticated('INVALID_CREDENTIALS', 'Email or password is incorrect.')
  }
  const ok = await verifyPassword(input.password, user.passwordHash)
  if (!ok) throw unauthenticated('INVALID_CREDENTIALS', 'Email or password is incorrect.')
  const token = await issueToken(db, user.id)
  return { token }
}

/** Revokes a raw bearer token immediately (idempotent). */
export async function revokeToken(db: Database, rawToken: string): Promise<void> {
  if (!rawToken) return
  await db
    .update(authTokens)
    .set({ revokedAt: new Date() })
    .where(eq(authTokens.tokenHash, hashToken(rawToken)))
}

/** Creates a completely fresh evaluation user, profile, and token on every call. */
export async function createEvalUser(db: Database, input: EvalTokenInput): Promise<{ token: string }> {
  if (!isSupportedDiet(input.diet)) {
    throw new AppError(422, 'INVALID_DIET', 'Unsupported dietary preference.')
  }
  const diet = input.diet
  const allergens = normalizeSupportedAllergens(input.allergens)
  const city = requireSupportedCity(input.city)
  const defaultBudget = normalizeBudget(input.budget)
  const email = `eval-${randomUUID()}@twiggy.invalid`
  return await db.transaction(async (tx) => {
    const inserted = await tx
      .insert(users)
      .values({ email, passwordHash: null })
      .returning({ id: users.id })
    const user = inserted[0]
    if (!user) throw new Error('User insert returned no row')
    await tx.insert(userProfiles).values({
      userId: user.id,
      name: 'Eval User',
      deliveryAddress: 'Eval Address',
      city,
      dietaryPreference: diet,
      allergens,
      defaultBudget,
    })
    const token = await issueToken(tx as unknown as Database, user.id)
    return { token }
  })
}

export async function requireAccountProfile(db: Database, userId: string) {
  const rows = await db.select().from(userProfiles).where(eq(userProfiles.userId, userId)).limit(1)
  const profile = rows[0]
  if (!profile) throw notFound('PROFILE_NOT_FOUND', 'Profile not found.')
  return profile
}

export { hashToken }
