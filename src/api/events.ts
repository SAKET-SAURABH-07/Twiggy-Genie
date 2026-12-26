import { Hono } from 'hono'
import { streamSSE } from 'hono/streaming'
import type { Database } from '../db/client.ts'
import type { TokenVerifier } from '../domain/auth.ts'
import { getCart } from '../domain/cart-service.ts'
import { AppError } from '../domain/errors.ts'
import { getHostGroup } from '../domain/group-service.ts'
import { onUserChange } from '../domain/live-events.ts'
import { getOrderTracking, listOrders } from '../domain/order-service.ts'
import { requireDbPrincipal, runRoute } from './http.ts'

const HEARTBEAT_MS = 20_000
/** Catches changes made by another server process; the usual path is the in-process notification. */
const FALLBACK_CHECK_MS = 15_000
/** Browsers reconnect by themselves, which also re-checks the token. */
const MAX_STREAM_MS = 30 * 60_000
const MAX_STREAMS_PER_USER = 6

const OPEN = new Set(['PLACED', 'ACCEPTED', 'PREPARING', 'OUT_FOR_DELIVERY'])

/**
 * `GET /api/events`: one live stream per open page (server-sent events).
 * - `ready` once connected
 * - `order` when an order is placed or its status changes, with its history
 * - `cart` when the cart changes anywhere: this page, Genie, an MCP client or a friend
 */
export function createEventRoutes(db: Database, verify: TokenVerifier, clock: () => Date) {
  const app = new Hono()
  const openStreams = new Map<string, number>()

  app.get('/events', async (c) =>
    runRoute(c, async () => {
      const principal = await requireDbPrincipal(c, verify)
      if (principal instanceof Response) return principal
      const { userId } = principal
      if ((openStreams.get(userId) ?? 0) >= MAX_STREAMS_PER_USER) {
        throw new AppError(429, 'TOO_MANY_STREAMS', 'Too many pages are open. Close one and reload.')
      }
      const statuses = new Map((await listOrders(db, userId, 10)).map((order) => [order.id, order.status as string]))
      let cartKey = await currentCartKey(db, userId, clock)
      openStreams.set(userId, (openStreams.get(userId) ?? 0) + 1)

      c.header('X-Accel-Buffering', 'no')
      return streamSSE(c, async (stream) => {
        let wake = () => {}
        let changed = false
        const stopListening = onUserChange(userId, () => {
          changed = true
          wake()
        })
        stream.onAbort(() => wake())
        const startedAt = Date.now()
        let lastBeat = Date.now()
        let lastCheck = Date.now()
        try {
          await stream.writeSSE({ event: 'ready', data: JSON.stringify({ type: 'ready' }) })
          while (!stream.aborted && !stream.closed && Date.now() - startedAt < MAX_STREAM_MS) {
            if (!changed) {
              await new Promise<void>((resolve) => {
                const timer = setTimeout(resolve, 5_000)
                wake = () => {
                  clearTimeout(timer)
                  resolve()
                }
              })
            }
            if (stream.aborted || stream.closed) break
            // The database is only asked when something happened, or now and then while an order is open.
            const orderOpen = [...statuses.values()].some((status) => OPEN.has(status))
            if (changed || (orderOpen && Date.now() - lastCheck >= FALLBACK_CHECK_MS)) {
              changed = false
              lastCheck = Date.now()
              for (const order of await listOrders(db, userId, 10)) {
                if (statuses.get(order.id) === order.status) continue
                statuses.set(order.id, order.status)
                const tracking = await getOrderTracking(db, userId, order.id)
                await stream.writeSSE({ event: 'order', data: JSON.stringify({ type: 'order', ...tracking }) })
              }
              const key = await currentCartKey(db, userId, clock)
              if (key !== cartKey) {
                cartKey = key
                const [cart, group] = await Promise.all([getCart(db, userId, clock), getHostGroup(db, userId, clock)])
                await stream.writeSSE({ event: 'cart', data: JSON.stringify({ type: 'cart', cart, group }) })
              }
            }
            if (Date.now() - lastBeat >= HEARTBEAT_MS) {
              lastBeat = Date.now()
              await stream.writeSSE({ event: 'ping', data: '{"type":"ping"}' })
            }
          }
        } catch (error) {
          // Handled here, because the stream helper would otherwise send the error's own text to the browser.
          console.error('Event stream failed:', error instanceof Error ? error.message : 'unknown error')
        } finally {
          stopListening()
          const left = (openStreams.get(userId) ?? 1) - 1
          if (left > 0) openStreams.set(userId, left)
          else openStreams.delete(userId)
        }
      }, async (error) => {
        console.error('Event stream failed:', error.message)
      })
    }),
  )
  return app
}

async function currentCartKey(db: Database, userId: string, clock: () => Date): Promise<string> {
  const [cart, group] = await Promise.all([getCart(db, userId, clock), getHostGroup(db, userId, clock)])
  return `${cart.cart?.id ?? 'none'}:${cart.cart?.version ?? 0}:${group?.code ?? ''}:${group?.members.length ?? 0}`
}
