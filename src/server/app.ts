import { sql } from 'drizzle-orm'
import { Hono } from 'hono'
import { bodyLimit } from 'hono/body-limit'
import { secureHeaders } from 'hono/secure-headers'
import { createCartRoutes } from '../api/cart.ts'
import { createCatalogueRoutes } from '../api/catalogue.ts'
import { createGenieRoutes } from '../api/genie.ts'
import { serviceUnavailableResponse } from '../api/http.ts'
import { createOrderRoutes } from '../api/orders.ts'
import { createEventRoutes } from '../api/events.ts'
import { createGroupRoutes } from '../api/group.ts'
import { createSimulatorRoutes } from '../api/simulator.ts'
import { createVoiceRoutes } from '../api/voice.ts'
import { createWeather } from '../domain/suggestions.ts'
import { createSarvamVoice, type VoiceClient } from '../domain/voice.ts'
import type { ClientAddressConfig } from '../api/client-ip.ts'
import { createUserRoutes, type AccountLimits } from '../api/users.ts'
import { createDatabaseTokenVerifier } from '../db/auth-token-verifier.ts'
import type { Database } from '../db/client.ts'
import { createTokenVerifier, type TokenRecord, type TokenVerifier } from '../domain/auth.ts'
import { createGroqClient } from '../domain/groq-client.ts'
import type { LlmClient, LlmProviderName } from '../domain/llm-client.ts'
import { createSarvamClient } from '../domain/sarvam-client.ts'
import type { SimulatorConfig } from '../domain/simulator-service.ts'
import type { LlmPricing } from '../domain/genie-service.ts'
import { createMcpRoute } from '../mcp/handler.ts'
import type { PlaceOrderConsent } from '../mcp/tools.ts'
import type { GroqConfig, SarvamConfig } from './env.ts'
import { createWebRoutes } from './web.ts'

export type AppOptions = {
  /** Static Phase 0 token records (used only when no verifier/db is provided). */
  tokens?: TokenRecord[]
  /** Explicit verifier override (used by tests and database-backed startup). */
  verifier?: TokenVerifier
  /** Optional database-backed verifier; defaults to `createDatabaseTokenVerifier(db)`. */
  dbVerifier?: TokenVerifier
  /** Shared Drizzle database instance for REST, MCP commerce tools, Genie, and simulator. */
  db?: Database
  allowedOriginHostnames: string[]
  /** Clock override for deterministic opening-hours and ETA tests. */
  clock?: () => Date
  /** Simulator config. Defaults to disabled. */
  simulator?: SimulatorConfig
  /** Active LLM provider ("groq" default, or "sarvam"). */
  llmProvider?: LlmProviderName
  /** Groq LLM config for Genie. Optional; returns 503 LLM_NOT_CONFIGURED if apiKey is unset. */
  groq?: GroqConfig
  /** Sarvam LLM config for Genie. Optional; returns 503 LLM_NOT_CONFIGURED if apiKey is unset. */
  sarvam?: SarvamConfig
  /** Optional injected LLM client (used by unit/integration tests). */
  llmClient?: LlmClient
  /** Legacy alias for injected Groq client (used by existing tests). */
  groqClient?: LlmClient
  /** Price per million tokens for cost reporting; unknown cost is reported as null. */
  pricing?: LlmPricing | null
  /** What `place_order` accepts over MCP. Defaults to `client`: the client's unverified word. `app` needs approval rows. */
  placeOrderConsent?: PlaceOrderConsent
  /** Speech in and out. Defaults to Sarvam when its key is set. */
  voice?: VoiceClient
  /** Used only to ask the weather service. Left out (tests), suggestions use the time of day. */
  weatherFetch?: typeof fetch
  publicBaseUrl?: string
  /** How to tell callers apart for the limits on new accounts. */
  clientAddress?: ClientAddressConfig
  /** Overrides the limits on new accounts (tests). */
  accountLimits?: Partial<AccountLimits>
}

const DEFAULT_GROQ_CONFIG: GroqConfig = {
  apiKey: undefined,
  model: 'openai/gpt-oss-120b',
  baseUrl: 'https://api.groq.com/openai/v1',
  timeoutMs: 45_000,
  maxToolIterations: 8,
}

const DEFAULT_SARVAM_CONFIG: SarvamConfig = {
  apiKey: undefined,
  model: 'sarvam-105b',
  baseUrl: 'https://api.sarvam.ai/v2',
  timeoutMs: 45_000,
  maxToolIterations: 8,
}

const DISABLED_SIMULATOR: SimulatorConfig = {
  enabled: false,
  secret: null,
  allowInProduction: false,
}

/** Generous for JSON requests, small enough that nobody can fill memory with one. */
const MAX_BODY_BYTES = 256 * 1024

/**
 * Composes the full Twiggy Genie Hono application:
 * - `GET /health` (process is up) and `GET /health/ready` (database answers)
 * - `GET /` and static assets (the web app in `src/web`)
 * - `/mcp` (the 8 required commerce tools and 5 additions, sharing domain services)
 * - `/api/*` (accounts, catalogue, cart, orders, group orders, live events, voice, genie)
 * - `/internal/simulator/*` (isolated, disabled by default, requires SIMULATOR_SECRET)
 */
export function createApp(options: AppOptions) {
  const app = new Hono()
  const clock = options.clock ?? (() => new Date())
  const simulator = options.simulator ?? DISABLED_SIMULATOR
  const llmProvider: LlmProviderName = options.llmProvider ?? 'groq'
  const groqConfig = options.groq ?? DEFAULT_GROQ_CONFIG
  const sarvamConfig = options.sarvam ?? DEFAULT_SARVAM_CONFIG
  const llmClient: LlmClient =
    options.llmClient ??
    options.groqClient ??
    (llmProvider === 'sarvam'
      ? createSarvamClient({ config: sarvamConfig })
      : createGroqClient({ config: groqConfig }))
  const activeMaxToolIterations =
    llmClient.provider === 'sarvam' ? sarvamConfig.maxToolIterations : groqConfig.maxToolIterations

  app.use(
    '*',
    secureHeaders({
      contentSecurityPolicy: {
        defaultSrc: ["'self'"],
        imgSrc: ["'self'", 'data:'],
        // Spoken replies are played from memory.
        mediaSrc: ["'self'", 'blob:'],
        objectSrc: ["'none'"],
        baseUri: ["'none'"],
        frameAncestors: ["'none'"],
        formAction: ["'self'"],
      },
      referrerPolicy: 'same-origin',
      permissionsPolicy: { geolocation: ['self'], microphone: ['self'], camera: [] },
    }),
  )
  const smallBody = bodyLimit({
    maxSize: MAX_BODY_BYTES,
    onError: (c) => c.json({ error: { code: 'BODY_TOO_LARGE', message: 'The request is too large.' } }, 413),
  })
  // Recordings are bigger than any JSON request; that one route sets its own limit.
  app.use('*', (c, next) => (c.req.path === '/api/voice/transcribe' ? next() : smallBody(c, next)))
  app.notFound((c) => c.json({ error: { code: 'NOT_FOUND', message: 'Nothing exists at this address.' } }, 404))
  app.onError((error, c) => {
    console.error('Unhandled error:', error instanceof Error ? error.message : 'unknown error')
    return c.json({ error: { code: 'INTERNAL_ERROR', message: 'An unexpected error occurred.' } }, 500)
  })

  app.get('/health/ready', async (c) => {
    if (!options.db) return c.json({ ready: false, database: 'not_configured' }, 503)
    try {
      await options.db.execute(sql`SELECT 1 FROM restaurants LIMIT 1`)
      return c.json({ ready: true, database: 'up' }, 200)
    } catch {
      return c.json({ ready: false, database: 'down' }, 503)
    }
  })

  app.get('/health', (c) =>
    c.json(
      {
        ok: true,
        databaseConfigured: options.db !== undefined,
        simulatorEnabled: simulator.enabled,
        llmProvider: llmClient.provider,
        llmConfigured: llmClient.isConfigured(),
        llmModel: llmClient.getModel(),
        groqConfigured: llmClient.provider === 'groq' ? llmClient.isConfigured() : false,
        groqModel: groqConfig.model,
      },
      200,
    ),
  )

  // MCP route:
  // - If `verifier` is explicitly passed (unit/async tests), use it.
  // - If `db` is configured without explicit `verifier`, use DB-backed tokens.
  // - Otherwise use static Phase 0 `AUTH_TOKENS` records.
  const mcpVerifier: TokenVerifier =
    options.verifier ??
    (options.db
      ? options.dbVerifier ?? createDatabaseTokenVerifier(options.db)
      : createTokenVerifier(options.tokens ?? []))

  app.all(
    '/mcp',
    createMcpRoute(mcpVerifier, options.allowedOriginHostnames, {
      db: options.db,
      clock,
      placeOrderConsent: options.placeOrderConsent,
      publicBaseUrl: options.publicBaseUrl,
    }),
  )

  if (options.db) {
    // REST commerce routes ALWAYS use DB-backed bearer auth (no static AUTH_TOKENS fallback).
    const restVerifier = options.dbVerifier ?? createDatabaseTokenVerifier(options.db)
    app.route('/api', createUserRoutes(options.db, restVerifier, { limits: options.accountLimits, clientAddress: options.clientAddress }))
    app.route('/api', createCatalogueRoutes(options.db, restVerifier, clock))
    app.route('/api', createCartRoutes(options.db, restVerifier, clock))
    app.route('/api', createOrderRoutes(options.db, restVerifier, clock))
    app.route('/api', createGroupRoutes(options.db, restVerifier, clock))
    app.route('/api', createEventRoutes(options.db, restVerifier, clock))
    app.route('/api', createVoiceRoutes(restVerifier, options.voice ?? createSarvamVoice({ apiKey: sarvamConfig.apiKey })))
    const weatherOf = createWeather(options.weatherFetch ?? null)
    app.route(
      '/api',
      createGenieRoutes(options.db, restVerifier, {
        llmClient,
        mcpFetch: (req) => Promise.resolve(app.fetch(req)),
        maxToolIterations: activeMaxToolIterations,
        pricing: options.pricing,
        clock,
        weatherOf,
      }),
    )
    app.route('/internal/simulator', createSimulatorRoutes(options.db, simulator))
  } else {
    app.all('/api/*', (c) => serviceUnavailableResponse(c))
    app.all('/internal/simulator/*', (c) =>
      c.json(
        { error: { code: 'SIMULATOR_DISABLED', message: 'Order lifecycle simulator is disabled.' } },
        404,
      ),
    )
  }

  app.route('/', createWebRoutes())

  return app
}
