import { notifyUser, onOrderPlaced } from './live-events.ts'
import { and, asc, eq, inArray, lt } from 'drizzle-orm'
import type { Database } from '../db/client.ts'
import { orderStatusHistory, orders } from '../db/schema/index.ts'
import { isUuid } from './auth.ts'
import { AppError, conflict, notFound, unprocessable } from './errors.ts'
import { getOrderTracking, SIMULATOR_NOTE_PREFIX } from './order-service.ts'

export type OrderStatus =
  | 'PLACED'
  | 'ACCEPTED'
  | 'PREPARING'
  | 'OUT_FOR_DELIVERY'
  | 'DELIVERED'
  | 'CANCELLED'

/** Strictly linear forward progression enforced by the simulator. */
export const NEXT_ORDER_STATUS: Partial<Record<OrderStatus, OrderStatus>> = {
  PLACED: 'ACCEPTED',
  ACCEPTED: 'PREPARING',
  PREPARING: 'OUT_FOR_DELIVERY',
  OUT_FOR_DELIVERY: 'DELIVERED',
}

export type SimulatorConfig = {
  enabled: boolean
  secret: string | null
  allowInProduction: boolean
  /** When set, orders move one step on their own after this many seconds in a status. */
  autoAdvanceSeconds?: number | null
}

/**
 * Parses simulator configuration from environment variables.
 * Disabled by default; fails closed when enabled without a strong secret or
 * when NODE_ENV=production without explicit SIMULATOR_ALLOW_IN_PROD=true.
 */
export function loadSimulatorConfig(source: NodeJS.ProcessEnv = process.env): SimulatorConfig {
  const enabled = source['SIMULATOR_ENABLED'] === 'true'
  const allowInProduction = source['SIMULATOR_ALLOW_IN_PROD'] === 'true'
  const isProd = source['NODE_ENV'] === 'production'
  const rawSecret = source['SIMULATOR_SECRET']?.trim() ?? ''

  if (!enabled) {
    return { enabled: false, secret: null, allowInProduction, autoAdvanceSeconds: null }
  }
  if (isProd && !allowInProduction) {
    throw new Error('SIMULATOR_ENABLED=true is blocked when NODE_ENV=production unless SIMULATOR_ALLOW_IN_PROD=true.')
  }
  if (rawSecret.length < 16) {
    throw new Error('SIMULATOR_ENABLED=true requires SIMULATOR_SECRET with at least 16 characters.')
  }
  const rawAuto = source['SIMULATOR_AUTO_ADVANCE_SECONDS']?.trim() ?? ''
  const autoAdvanceSeconds = rawAuto === '' ? null : Number(rawAuto)
  if (autoAdvanceSeconds !== null && (!Number.isInteger(autoAdvanceSeconds) || autoAdvanceSeconds < 5 || autoAdvanceSeconds > 3600)) {
    throw new Error('Invalid SIMULATOR_AUTO_ADVANCE_SECONDS (expected a whole number from 5 to 3600).')
  }
  return { enabled: true, secret: rawSecret, allowInProduction, autoAdvanceSeconds }
}

/**
 * Advances an order strictly one legal forward step as `changed_by = 'system'`.
 * Rejects terminal orders, illegal jumps, and mismatched optional expectedTarget.
 */
export async function simulateAdvanceOrder(
  db: Database,
  orderId: string,
  options: { note?: string; expectedTarget?: string } = {},
) {
  if (!isUuid(orderId)) throw notFound('ORDER_NOT_FOUND', 'Order not found.')
  const noteText = options.note?.trim()
    ? `${SIMULATOR_NOTE_PREFIX} ${options.note.trim()}`
    : '[SIMULATOR] Automated lifecycle advancement.'

  let targetUserId: string
  await db.transaction(async (tx) => {
    const executor = tx as unknown as Database
    const [order] = await executor
      .select()
      .from(orders)
      .where(eq(orders.id, orderId))
      .for('update')
    if (!order) throw notFound('ORDER_NOT_FOUND', 'Order not found.')
    targetUserId = order.userId

    const next = NEXT_ORDER_STATUS[order.status as OrderStatus]
    if (!next) {
      throw conflict('ORDER_TERMINAL', `Order in status ${order.status} cannot be advanced further.`)
    }
    if (options.expectedTarget !== undefined && options.expectedTarget !== next) {
      throw unprocessable(
        'INVALID_TRANSITION',
        `Illegal transition requested: ${order.status} -> ${options.expectedTarget}. Next legal status is ${next}.`,
      )
    }

    await executor
      .update(orders)
      .set({ status: next, updatedAt: new Date() })
      .where(and(eq(orders.id, orderId), eq(orders.status, order.status)))

    await executor.insert(orderStatusHistory).values({
      orderId: order.id,
      fromStatus: order.status,
      toStatus: next,
      changedBy: 'system',
      note: noteText,
    })
  })

  notifyUser(targetUserId!)
  return await getOrderTracking(db, targetUserId!, orderId)
}

/**
 * Moves every open order that has waited `autoAdvanceSeconds` in its status forward by one step.
 *
 * State lives entirely in PostgreSQL (`orders.updated_at`), so a restart resumes where it left off.
 * Naming the expected next status means an order that a customer cancelled, or another instance
 * already advanced, is skipped instead of being moved twice.
 */
export async function autoAdvanceOrders(db: Database, autoAdvanceSeconds: number, now = new Date()): Promise<number> {
  const due = await db
    .select({ id: orders.id, status: orders.status })
    .from(orders)
    .where(
      and(
        inArray(orders.status, Object.keys(NEXT_ORDER_STATUS) as OrderStatus[]),
        lt(orders.updatedAt, new Date(now.getTime() - autoAdvanceSeconds * 1000)),
      ),
    )
    .orderBy(asc(orders.updatedAt))
    .limit(50)
  let advanced = 0
  for (const order of due) {
    try {
      await simulateAdvanceOrder(db, order.id, { expectedTarget: NEXT_ORDER_STATUS[order.status] })
      advanced++
    } catch (error) {
      if (!(error instanceof AppError)) throw error
    }
  }
  return advanced
}

/** When the longest-waiting open order is next due to move, or null when no order is open. */
async function nextDue(db: Database, autoAdvanceSeconds: number): Promise<number | null> {
  const [oldest] = await db
    .select({ updatedAt: orders.updatedAt })
    .from(orders)
    .where(inArray(orders.status, Object.keys(NEXT_ORDER_STATUS) as OrderStatus[]))
    .orderBy(asc(orders.updatedAt))
    .limit(1)
  return oldest ? oldest.updatedAt.getTime() + autoAdvanceSeconds * 1000 : null
}

/**
 * Moves demo orders forward in the background. It sleeps until the next order is due and does not touch
 * the database at all while none is open: free hosted databases meter the time they are kept awake.
 * Returns a stop function that waits for a running pass to finish.
 */
export function startAutoAdvance(db: Database, autoAdvanceSeconds: number): () => Promise<void> {
  let running: Promise<unknown> = Promise.resolve()
  let timer: NodeJS.Timeout | undefined
  let busy = false
  let stopped = false

  const schedule = (delayMs: number) => {
    clearTimeout(timer)
    if (!stopped) timer = setTimeout(pass, delayMs)
  }
  const pass = () => {
    busy = true
    running = (async () => {
      let delay: number | null = 5_000
      try {
        await autoAdvanceOrders(db, autoAdvanceSeconds)
        const due = await nextDue(db, autoAdvanceSeconds)
        delay = due === null ? null : Math.max(1_000, due - Date.now() + 100)
      } catch (error) {
        console.error('Simulator pass failed:', error instanceof Error ? error.message : 'unknown error')
      }
      busy = false
      if (delay !== null) schedule(delay)
    })()
  }
  // A new order may be due before the pass already planned, so plan again from the database.
  const stopListening = onOrderPlaced(() => { if (!busy) schedule(1_000) })
  pass()
  return async () => {
    stopped = true
    stopListening()
    clearTimeout(timer)
    await running
  }
}

/**
 * Cancels an order as `changed_by = 'system'` only when business rules allow
 * cancellation (`PLACED` or `ACCEPTED`).
 */
export async function simulateCancelOrder(
  db: Database,
  orderId: string,
  reason: string,
) {
  if (!isUuid(orderId)) throw notFound('ORDER_NOT_FOUND', 'Order not found.')
  const trimmedReason = reason.trim()
  if (!trimmedReason) {
    throw unprocessable('INVALID_CANCELLATION_REASON', 'A cancellation reason is required.')
  }
  const noteText = `${SIMULATOR_NOTE_PREFIX} ${trimmedReason}`

  let targetUserId: string
  await db.transaction(async (tx) => {
    const executor = tx as unknown as Database
    const [order] = await executor
      .select()
      .from(orders)
      .where(eq(orders.id, orderId))
      .for('update')
    if (!order) throw notFound('ORDER_NOT_FOUND', 'Order not found.')
    targetUserId = order.userId

    if (order.status !== 'PLACED' && order.status !== 'ACCEPTED') {
      throw conflict('ORDER_NOT_CANCELLABLE', `Order in status ${order.status} can no longer be cancelled.`)
    }

    await executor
      .update(orders)
      .set({
        status: 'CANCELLED',
        cancelledAt: new Date(),
        cancellationReason: noteText,
        updatedAt: new Date(),
      })
      .where(and(eq(orders.id, orderId), eq(orders.status, order.status)))

    await executor.insert(orderStatusHistory).values({
      orderId: order.id,
      fromStatus: order.status,
      toStatus: 'CANCELLED',
      changedBy: 'system',
      note: noteText,
    })
  })

  return await getOrderTracking(db, targetUserId!, orderId)
}
