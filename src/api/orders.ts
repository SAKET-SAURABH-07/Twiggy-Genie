import { Hono } from 'hono'
import * as z from 'zod'
import type { Database } from '../db/client.ts'
import type { TokenVerifier } from '../domain/auth.ts'
import {
  approveConfirmation,
  cancelOrder,
  createPreview,
  getConfirmation,
  getOrder,
  getOrderTracking,
  listOrders,
  placeOrder,
} from '../domain/order-service.ts'
import { recordOrderInConversation } from '../domain/genie-service.ts'
import { parseJsonBody, requireDbPrincipal, runRoute } from './http.ts'

const approveSchema = z.strictObject({
  kind: z.enum(['NORMAL', 'HIGH_VALUE']).default('NORMAL'),
  snapshotHash: z.string().regex(/^[0-9a-f]{64}$/),
})

// Intentionally rejects any caller-supplied `approved: true` or `highValueApproved: true`
// fields via strictObject; approvals must exist as immutable DB rows.
const placeOrderSchema = z.strictObject({
  confirmationId: z.string().trim().min(1).max(64),
  deliveryInstructions: z.string().max(500).optional(),
  idempotencyKey: z.string().trim().min(1).max(255).optional(),
  /** The chat this checkout came from; the server records the real order in it. */
  conversationId: z.string().trim().min(1).max(64).optional(),
})

// As over MCP, a reason is welcome but not needed, so a cancel with no body works.
const cancelOrderSchema = z.strictObject({
  reason: z.string().trim().min(1).max(500).default('No reason given'),
})

export function createOrderRoutes(
  db: Database,
  verify: TokenVerifier,
  clock: () => Date = () => new Date(),
) {
  const app = new Hono()

  app.post('/orders/preview', async (c) =>
    runRoute(c, async () => {
      const principal = await requireDbPrincipal(c, verify)
      if (principal instanceof Response) return principal
      const preview = await createPreview(db, principal.userId, { clock })
      return c.json(preview, 200)
    }),
  )

  app.get('/orders/confirmations/:id', async (c) =>
    runRoute(c, async () => {
      const principal = await requireDbPrincipal(c, verify)
      if (principal instanceof Response) return principal
      const confirmation = await getConfirmation(db, principal.userId, c.req.param('id'), new Date())
      return c.json(confirmation, 200)
    }),
  )

  // REST-only human consent step (never exposed as an MCP tool).
  app.post('/orders/confirmations/:id/approve', async (c) =>
    runRoute(c, async () => {
      const principal = await requireDbPrincipal(c, verify)
      if (principal instanceof Response) return principal
      const data = await parseJsonBody(c, approveSchema)
      const approval = await approveConfirmation(
        db,
        principal.userId,
        c.req.param('id'),
        data.kind,
        data.snapshotHash,
      )
      return c.json(approval, 200)
    }),
  )

  app.get('/orders', async (c) =>
    runRoute(c, async () => {
      const principal = await requireDbPrincipal(c, verify)
      if (principal instanceof Response) return principal
      const orders = await listOrders(db, principal.userId)
      return c.json({ orders }, 200)
    }),
  )

  app.post('/orders', async (c) =>
    runRoute(c, async () => {
      const principal = await requireDbPrincipal(c, verify)
      if (principal instanceof Response) return principal
      const data = await parseJsonBody(c, placeOrderSchema)
      const order = await placeOrder(db, principal.userId, data.confirmationId, {
        deliveryInstructions: data.deliveryInstructions,
        idempotencyKey: data.idempotencyKey,
        clock,
      })
      if (data.conversationId) await recordOrderInConversation(db, principal.userId, data.conversationId, order)
      return c.json({ order }, 201)
    }),
  )

  app.get('/orders/:id', async (c) =>
    runRoute(c, async () => {
      const principal = await requireDbPrincipal(c, verify)
      if (principal instanceof Response) return principal
      const order = await getOrder(db, principal.userId, c.req.param('id'))
      return c.json({ order }, 200)
    }),
  )

  app.get('/orders/:id/track', async (c) =>
    runRoute(c, async () => {
      const principal = await requireDbPrincipal(c, verify)
      if (principal instanceof Response) return principal
      const tracking = await getOrderTracking(db, principal.userId, c.req.param('id'))
      return c.json(tracking, 200)
    }),
  )

  app.post('/orders/:id/cancel', async (c) =>
    runRoute(c, async () => {
      const principal = await requireDbPrincipal(c, verify)
      if (principal instanceof Response) return principal
      const data = (await c.req.text()).trim() === '' ? cancelOrderSchema.parse({}) : await parseJsonBody(c, cancelOrderSchema)
      const order = await cancelOrder(db, principal.userId, c.req.param('id'), data.reason)
      return c.json({ order }, 200)
    }),
  )

  return app
}
