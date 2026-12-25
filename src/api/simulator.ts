import { timingSafeEqual } from 'node:crypto'
import { Hono } from 'hono'
import * as z from 'zod'
import type { Database } from '../db/client.ts'
import {
  simulateAdvanceOrder,
  simulateCancelOrder,
  type SimulatorConfig,
} from '../domain/simulator-service.ts'
import { extractBearerToken, parseJsonBody, runRoute } from './http.ts'

const advanceSchema = z.strictObject({
  note: z.string().max(500).optional(),
  // Optional assertion; simulator still rejects any value other than the next legal status.
  targetStatus: z
    .enum(['PLACED', 'ACCEPTED', 'PREPARING', 'OUT_FOR_DELIVERY', 'DELIVERED', 'CANCELLED'])
    .optional(),
})

const cancelSchema = z.strictObject({
  reason: z.string().trim().min(1).max(500),
})

function verifySimulatorSecret(header: string | undefined, expectedSecret: string): boolean {
  const presented = extractBearerToken(header)
  if (!presented) return false
  const a = Buffer.from(presented, 'utf8')
  const b = Buffer.from(expectedSecret, 'utf8')
  if (a.length !== b.length) return false
  return timingSafeEqual(a, b)
}

/**
 * Isolated internal lifecycle simulator routes.
 *
 * - Mounted under `/internal/simulator`, never under customer `/orders/*`
 * - Never registered as an MCP tool
 * - Returns 404 when disabled (default)
 * - Requires dedicated `SIMULATOR_SECRET` (never accepts customer bearer tokens)
 */
export function createSimulatorRoutes(db: Database, config: SimulatorConfig) {
  const app = new Hono()

  app.use('*', async (c, next) => {
    if (!config.enabled || !config.secret) {
      return c.json(
        { error: { code: 'SIMULATOR_DISABLED', message: 'Order lifecycle simulator is disabled.' } },
        404,
      )
    }
    if (!verifySimulatorSecret(c.req.header('authorization'), config.secret)) {
      c.header('WWW-Authenticate', 'Bearer')
      return c.json(
        { error: { code: 'FORBIDDEN_SIMULATOR', message: 'Valid simulator credentials are required.' } },
        403,
      )
    }
    await next()
  })

  app.post('/orders/:id/advance', async (c) =>
    runRoute(c, async () => {
      let body: z.infer<typeof advanceSchema> = {}
      const rawText = await c.req.text()
      if (rawText.trim().length > 0) {
        let parsedJson: unknown
        try {
          parsedJson = JSON.parse(rawText)
        } catch {
          return c.json(
            { error: { code: 'INVALID_INPUT', message: 'Request body must be valid JSON.' } },
            400,
          )
        }
        const checked = advanceSchema.safeParse(parsedJson)
        if (!checked.success) {
          return c.json(
            {
              error: {
                code: 'INVALID_INPUT',
                message: 'The request body is invalid.',
                details: checked.error.issues.map((i) => ({ path: i.path.join('.'), message: i.message })),
              },
            },
            400,
          )
        }
        body = checked.data
      }
      const tracking = await simulateAdvanceOrder(db, c.req.param('id'), {
        note: body.note,
        expectedTarget: body.targetStatus,
      })
      return c.json(tracking, 200)
    }),
  )

  app.post('/orders/:id/cancel', async (c) =>
    runRoute(c, async () => {
      const data = await parseJsonBody(c, cancelSchema)
      const tracking = await simulateCancelOrder(db, c.req.param('id'), data.reason)
      return c.json(tracking, 200)
    }),
  )

  return app
}
