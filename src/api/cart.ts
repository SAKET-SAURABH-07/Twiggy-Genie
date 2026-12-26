import { Hono } from 'hono'
import * as z from 'zod'
import type { Database } from '../db/client.ts'
import type { TokenVerifier } from '../domain/auth.ts'
import { addItem, clearCart, getCart, MAX_ITEM_QUANTITY, removeItem, updateItem } from '../domain/cart-service.ts'
import { parseJsonBody, requireDbPrincipal, runRoute } from './http.ts'

const addItemSchema = z.strictObject({
  // Optional, as over MCP: a dish belongs to exactly one restaurant.
  restaurantId: z.string().trim().min(1).max(32).optional(),
  dishId: z.string().trim().min(1).max(32),
  quantity: z.number().int().min(1).max(MAX_ITEM_QUANTITY).default(1),
})

const updateItemSchema = z.strictObject({
  quantity: z.number().int().min(1).max(MAX_ITEM_QUANTITY),
})

export function createCartRoutes(
  db: Database,
  verify: TokenVerifier,
  clock: () => Date = () => new Date(),
) {
  const app = new Hono()

  app.get('/cart', async (c) =>
    runRoute(c, async () => {
      const principal = await requireDbPrincipal(c, verify)
      if (principal instanceof Response) return principal
      const cart = await getCart(db, principal.userId, clock)
      return c.json(cart, 200)
    }),
  )

  app.post('/cart/items', async (c) =>
    runRoute(c, async () => {
      const principal = await requireDbPrincipal(c, verify)
      if (principal instanceof Response) return principal
      const data = await parseJsonBody(c, addItemSchema)
      const cart = await addItem(db, principal.userId, data, clock)
      return c.json(cart, 200)
    }),
  )

  app.patch('/cart/items/:dishId', async (c) =>
    runRoute(c, async () => {
      const principal = await requireDbPrincipal(c, verify)
      if (principal instanceof Response) return principal
      const data = await parseJsonBody(c, updateItemSchema)
      const cart = await updateItem(db, principal.userId, c.req.param('dishId'), data.quantity, clock)
      return c.json(cart, 200)
    }),
  )

  app.delete('/cart/items/:dishId', async (c) =>
    runRoute(c, async () => {
      const principal = await requireDbPrincipal(c, verify)
      if (principal instanceof Response) return principal
      const cart = await removeItem(db, principal.userId, c.req.param('dishId'), clock)
      return c.json(cart, 200)
    }),
  )

  app.delete('/cart', async (c) =>
    runRoute(c, async () => {
      const principal = await requireDbPrincipal(c, verify)
      if (principal instanceof Response) return principal
      const cart = await clearCart(db, principal.userId, clock)
      return c.json(cart, 200)
    }),
  )

  return app
}
