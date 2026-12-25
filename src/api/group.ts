import { Hono } from 'hono'
import * as z from 'zod'
import type { Database } from '../db/client.ts'
import type { TokenVerifier } from '../domain/auth.ts'
import { closeGroup, getGuestGroup, getHostGroup, joinGroup, MAX_GUEST_QUANTITY, setGuestQuantity, startGroup } from '../domain/group-service.ts'
import { createRateLimiter } from '../domain/rate-limit.ts'
import { parseJsonBody, requireDbPrincipal, runRoute } from './http.ts'

const startSchema = z.strictObject({ restaurantId: z.string().trim().min(1).max(32).optional() })
const joinSchema = z.strictObject({ name: z.string().trim().min(1).max(40) })
const quantitySchema = z.strictObject({ quantity: z.number().int().min(0).max(MAX_GUEST_QUANTITY) })

/**
 * Group orders. The host uses `/group` with their own token. Friends use `/group/:code/...` from the
 * shared link without an account: the code lets them read the menu and, once joined, add dishes. It
 * gives no access to the host's profile, orders, chat or checkout.
 */
export function createGroupRoutes(db: Database, verify: TokenVerifier, clock: () => Date) {
  const app = new Hono()
  const joins = createRateLimiter({ limit: 30, windowMs: 60 * 60_000 })
  const edits = createRateLimiter({ limit: 60, windowMs: 60_000 })

  app.post('/group', async (c) =>
    runRoute(c, async () => {
      const principal = await requireDbPrincipal(c, verify)
      if (principal instanceof Response) return principal
      const { restaurantId } = await parseJsonBody(c, startSchema)
      return c.json({ group: await startGroup(db, principal.userId, restaurantId, clock) }, 200)
    }),
  )
  app.get('/group', async (c) =>
    runRoute(c, async () => {
      const principal = await requireDbPrincipal(c, verify)
      if (principal instanceof Response) return principal
      return c.json({ group: await getHostGroup(db, principal.userId, clock) }, 200)
    }),
  )
  app.delete('/group', async (c) =>
    runRoute(c, async () => {
      const principal = await requireDbPrincipal(c, verify)
      if (principal instanceof Response) return principal
      await closeGroup(db, principal.userId)
      return c.json({ group: null }, 200)
    }),
  )

  app.get('/group/:code', async (c) =>
    runRoute(c, async () => c.json(await getGuestGroup(db, c.req.param('code'), c.req.header('x-group-member'), clock), 200)),
  )
  app.post('/group/:code/join', async (c) =>
    runRoute(c, async () => {
      const code = c.req.param('code')
      const { name } = await parseJsonBody(c, joinSchema)
      joins.check(code, 'Too many people are joining at once. Please try again later.')
      joins.hit(code)
      return c.json(await joinGroup(db, code, name), 201)
    }),
  )
  app.put('/group/:code/items/:dishId', async (c) =>
    runRoute(c, async () => {
      const code = c.req.param('code')
      const member = c.req.header('x-group-member')
      const { quantity } = await parseJsonBody(c, quantitySchema)
      edits.check(code, 'Lots of changes at once. Please wait a moment.')
      edits.hit(code)
      await setGuestQuantity(db, code, member, c.req.param('dishId'), quantity, clock)
      return c.json(await getGuestGroup(db, code, member, clock), 200)
    }),
  )
  return app
}
