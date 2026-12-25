import { Hono, type Context } from 'hono'
import * as z from 'zod'
import type { Database } from '../db/client.ts'
import type { TokenVerifier } from '../domain/auth.ts'
import { createEvalUser, login, revokeToken, signup } from '../domain/auth-service.ts'
import { getAccount, updateProfile } from '../domain/profile-service.ts'
import { createRateLimiter } from '../domain/rate-limit.ts'
import { clientNetwork, type ClientAddressConfig } from './client-ip.ts'
import { extractBearerToken, parseJsonBody, requireDbPrincipal, runRoute } from './http.ts'

const dietEnum = z.enum(['veg', 'eggetarian', 'nonveg', 'jain'])

const signupSchema = z.strictObject({
  email: z.string().email().max(320),
  password: z.string().min(8).max(128),
  name: z.string().trim().min(1).max(100),
  deliveryAddress: z.string().trim().min(1).max(500),
  city: z.string().trim().min(1).max(100),
  dietaryPreference: dietEnum,
  allergens: z.array(z.string()).default([]),
  defaultBudget: z.number().finite().positive().max(100000).nullable().optional(),
})

const loginSchema = z.strictObject({
  email: z.string().email().max(320),
  password: z.string().min(1).max(128),
})

const deliveryLocationSchema = z.strictObject({
  lat: z.number().finite().min(-90).max(90),
  lng: z.number().finite().min(-180).max(180),
})

const profileUpdateSchema = z.strictObject({
  name: z.string().trim().min(1).max(100).optional(),
  deliveryAddress: z.string().trim().min(1).max(500).optional(),
  city: z.string().trim().min(1).max(100).optional(),
  dietaryPreference: dietEnum.optional(),
  allergens: z.array(z.string()).optional(),
  defaultBudget: z.number().finite().positive().max(100000).nullable().optional(),
  deliveryLocation: deliveryLocationSchema.nullable().optional(),
})

// Extra keys are ignored rather than rejected, so a newer evaluation harness cannot be locked out.
const evalTokenSchema = z.object({
  diet: dietEnum,
  allergens: z.array(z.string()).default([]),
  city: z.string().trim().min(1).max(100),
  budget: z.number().finite().positive().max(100000).nullish(),
})

/** New accounts allowed in ten minutes, from one address and from everyone together. */
export type AccountLimits = { evalPerIp: number; evalOverall: number; signupPerIp: number; signupOverall: number }
const ACCOUNT_LIMITS: AccountLimits = { evalPerIp: 300, evalOverall: 2_000, signupPerIp: 30, signupOverall: 300 }

export function createUserRoutes(
  db: Database, verify: TokenVerifier, options: { limits?: Partial<AccountLimits>; clientAddress?: ClientAddressConfig } = {},
) {
  const app = new Hono()
  const limits = { ...ACCOUNT_LIMITS, ...options.limits }
  /** Counted before any work is done, so a refused call costs nothing. */
  const limitPer = (perIp: number, overall: number, message: string) => {
    const [each, all] = [perIp, overall].map((limit) => createRateLimiter({ limit, windowMs: 10 * 60_000 })) as [ReturnType<typeof createRateLimiter>, ReturnType<typeof createRateLimiter>]
    return (c: Context) => {
      const network = clientNetwork(c, options.clientAddress ?? { sharedProxy: false })
      if (network) each.check(network, message)
      all.check('all', message)
      if (network) each.hit(network)
      all.hit('all')
    }
  }
  const limitSignup = limitPer(limits.signupPerIp, limits.signupOverall, 'Too many new accounts were made just now. Please try again in a few minutes.')
  const limitEval = limitPer(limits.evalPerIp, limits.evalOverall, 'Too many evaluation tokens were made just now. Please try again in a few minutes.')
  // Per account; a successful sign-in resets the count.
  const loginAttempts = createRateLimiter({ limit: 10, windowMs: 15 * 60_000 })

  const handleSignup = async (c: Context) =>
    runRoute(c, async () => {
      limitSignup(c)
      const data = await parseJsonBody(c, signupSchema)
      const result = await signup(db, data)
      return c.json({ token: result.token }, 201)
    })

  const handleLogin = async (c: Context) =>
    runRoute(c, async () => {
      const data = await parseJsonBody(c, loginSchema)
      const account = data.email.trim().toLowerCase()
      loginAttempts.check(account, 'Too many sign-in attempts. Please wait a few minutes and try again.')
      // Counted before the slow password check so parallel guesses cannot all slip under the limit.
      loginAttempts.hit(account)
      const result = await login(db, data)
      loginAttempts.clear(account)
      return c.json({ token: result.token }, 200)
    })

  const handleLogout = async (c: Context) =>
    runRoute(c, async () => {
      const principal = await requireDbPrincipal(c, verify)
      if (principal instanceof Response) return principal
      const token = extractBearerToken(c.req.header('authorization'))
      if (token) await revokeToken(db, token)
      return c.json({ ok: true }, 200)
    })

  const handleGetMe = async (c: Context) =>
    runRoute(c, async () => {
      const principal = await requireDbPrincipal(c, verify)
      if (principal instanceof Response) return principal
      const account = await getAccount(db, principal.userId)
      return c.json(
        {
          userId: account.user.id,
          email: account.user.email,
          profile: account.profile,
        },
        200,
      )
    })

  const handlePatchMe = async (c: Context) =>
    runRoute(c, async () => {
      const principal = await requireDbPrincipal(c, verify)
      if (principal instanceof Response) return principal
      const data = await parseJsonBody(c, profileUpdateSchema)
      const profile = await updateProfile(db, principal.userId, data)
      return c.json({ ok: true, profile }, 200)
    })

  app.post('/signup', handleSignup)
  app.post('/auth/signup', handleSignup)
  app.post('/login', handleLogin)
  app.post('/auth/login', handleLogin)
  app.post('/logout', handleLogout)
  app.post('/auth/logout', handleLogout)

  app.get('/me', handleGetMe)
  app.get('/auth/me', handleGetMe)
  app.get('/profile', handleGetMe)

  app.patch('/me', handlePatchMe)
  app.patch('/profile', handlePatchMe)

  // Evaluation token endpoint contract: returns exactly {"token":"..."}
  app.post('/eval/token', async (c) =>
    runRoute(c, async () => {
      limitEval(c)
      const data = await parseJsonBody(c, evalTokenSchema)
      const result = await createEvalUser(db, data)
      return c.json({ token: result.token }, 200)
    }),
  )

  return app
}
