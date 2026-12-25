import { Hono } from 'hono'
import { streamSSE } from 'hono/streaming'
import * as z from 'zod'
import type { Database } from '../db/client.ts'
import type { TokenVerifier } from '../domain/auth.ts'
import { AppError, conflict, toTransientError } from '../domain/errors.ts'
import { getConversationMessages, listConversations, runGenieTurn, type LlmPricing } from '../domain/genie-service.ts'
import type { LlmClient } from '../domain/llm-client.ts'
import { createMcpBridge, type McpBridgeFetch } from '../domain/mcp-bridge.ts'
import { getUsual } from '../domain/usual-service.ts'
import { getSuggestions, type WeatherLookup } from '../domain/suggestions.ts'
import { normalizeCity } from '../domain/guardrails.ts'
import { createRateLimiter } from '../domain/rate-limit.ts'
import { parseJsonBody, requireDbPrincipal, runRoute } from './http.ts'

const chatSchema = z.strictObject({
  message: z.string().trim().min(1).max(2000),
  conversationId: z.string().trim().min(1).max(64).optional(),
  stream: z.boolean().optional(),
})

export type GenieRouteOptions = {
  llmClient: LlmClient
  mcpFetch: McpBridgeFetch
  mcpEndpointUrl?: string
  maxToolIterations?: number
  pricing?: LlmPricing | null
  clock?: () => Date
  weatherOf?: WeatherLookup
  /** Turns one customer may start per minute; protects the LLM budget. */
  maxTurnsPerMinute?: number
}

function extractBearerToken(authorizationHeader: string | undefined): string | null {
  if (!authorizationHeader) return null
  const match = /^Bearer ([A-Za-z0-9._~+/-]+=*)$/i.exec(authorizationHeader.trim())
  return match?.[1] ?? null
}

export function createGenieRoutes(
  db: Database,
  verify: TokenVerifier,
  options: GenieRouteOptions,
) {
  const app = new Hono()
  const turns = createRateLimiter({ limit: options.maxTurnsPerMinute ?? 20, windowMs: 60_000 })
  // One reply at a time per customer: two turns racing on one cart would each act on stale state.
  const replying = new Set<string>()

  app.get('/genie/status', (c) =>
    c.json(
      {
        mode: 'llm',
        provider: options.llmClient.provider,
        model: options.llmClient.getModel(),
        configured: options.llmClient.isConfigured(),
      },
      200,
    ),
  )

  const clock = options.clock ?? (() => new Date())
  const weatherOf: WeatherLookup = options.weatherOf ?? (async () => null)

  /** "raining, 24°C" for Genie's context. Never holds up a reply: a slow answer is simply left out. */
  const momentIn = async (city: string): Promise<string | null> => {
    const known = normalizeCity(city)
    if (!known) return null
    const weather = await Promise.race([weatherOf(known), new Promise<null>((resolve) => setTimeout(() => resolve(null), 800))])
    return weather ? `${weather.kind === 'rain' ? 'raining' : weather.kind}, ${weather.temperatureC}°C` : null
  }

  /** Ideas for right now: the customer's usual, and dishes that suit the hour and the weather. */
  app.get('/suggestions', async (c) =>
    runRoute(c, async () => {
      const principal = await requireDbPrincipal(c, verify)
      if (principal instanceof Response) return principal
      const [usual, now] = await Promise.all([
        getUsual(db, principal.userId, clock()),
        getSuggestions(db, principal.userId, clock(), weatherOf),
      ])
      return c.json({ usual, now }, 200)
    }),
  )

  app.get('/genie/conversations', async (c) =>
    runRoute(c, async () => {
      const principal = await requireDbPrincipal(c, verify)
      if (principal instanceof Response) return principal
      const conversations = await listConversations(db, principal.userId)
      return c.json({ conversations }, 200)
    }),
  )

  app.get('/genie/conversations/:id', async (c) =>
    runRoute(c, async () => {
      const principal = await requireDbPrincipal(c, verify)
      if (principal instanceof Response) return principal
      const detail = await getConversationMessages(db, principal.userId, c.req.param('id'))
      return c.json(detail, 200)
    }),
  )

  app.post('/genie/chat', async (c) => {
    const principal = await requireDbPrincipal(c, verify)
    if (principal instanceof Response) return principal

    // Extract the caller's own verified bearer token in-memory only for the per-user MCP bridge.
    // It is never logged, cached across users, or persisted to PostgreSQL.
    const bearerToken = extractBearerToken(c.req.header('authorization'))
    if (!bearerToken) {
      return c.json(
        { error: { code: 'UNAUTHENTICATED', message: 'A valid bearer token is required.' } },
        401,
      )
    }

    const wantsStream =
      (c.req.header('accept') ?? '').includes('text/event-stream') ||
      new URL(c.req.url).searchParams.get('stream') === 'true'

    let data: z.infer<typeof chatSchema>
    try {
      data = await parseJsonBody(c, chatSchema)
    } catch (error) {
      return runRoute(c, async () => {
        throw error
      })
    }

    const refusal = await runRoute(c, async () => {
      turns.check(principal.userId, 'You are sending messages very quickly. Please wait a moment.')
      if (replying.has(principal.userId)) {
        throw conflict('TURN_IN_PROGRESS', 'Genie is still answering your last message.')
      }
      return new Response(null, { status: 204 })
    })
    if (refusal.status !== 204) return refusal
    turns.hit(principal.userId)
    replying.add(principal.userId)

    const mcpBridge = createMcpBridge({
      endpointUrl: options.mcpEndpointUrl ?? 'http://127.0.0.1/mcp',
      fetchFn: options.mcpFetch,
      bearerToken,
      blockedTools: ['place_order'],
    })

    if (!wantsStream && data.stream !== true) {
      return runRoute(c, async () => {
        const result = await runGenieTurn(db, principal.userId, data.message, {
          conversationId: data.conversationId,
          llmClient: options.llmClient,
          mcpBridge,
          maxToolIterations: options.maxToolIterations,
          pricing: options.pricing,
          clock,
          momentIn,
        })
        return c.json(result, 200)
      }).finally(() => replying.delete(principal.userId))
    }

    return streamSSE(c, async (stream) => {
      try {
        await runGenieTurn(db, principal.userId, data.message, {
          conversationId: data.conversationId,
          llmClient: options.llmClient,
          mcpBridge,
          maxToolIterations: options.maxToolIterations,
          pricing: options.pricing,
          clock,
          momentIn,
          // If the browser goes away the turn still finishes and is saved, so reopening the chat
          // shows the reply. Writes to a closed stream are simply dropped.
          onEvent: async (event) => {
            await stream.writeSSE({
              event: event.type,
              data: JSON.stringify(event),
            })
          },
        })
      } catch (error) {
        const known = error instanceof AppError ? error : toTransientError(error)
        if (!known) console.error('Genie turn failed:', error instanceof Error ? error.message : 'unknown error')
        // `type` matches every other event, so clients can switch on one field.
        await stream.writeSSE({
          event: 'error',
          data: JSON.stringify({
            type: 'error',
            error: {
              code: known?.code ?? 'GENIE_ERROR',
              message: known?.message ?? 'Genie turn failed. Please try again.',
            },
          }),
        })
      } finally {
        replying.delete(principal.userId)
      }
    })
  })

  return app
}
