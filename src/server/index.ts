import { serve } from '@hono/node-server'
import { createDatabase } from '../db/client.ts'
import { startAutoAdvance } from '../domain/simulator-service.ts'
import { createApp } from './app.ts'
import { loadEnv } from './env.ts'

const env = loadEnv()
const connection = env.databaseUrl ? createDatabase(env.databaseUrl) : undefined

if (env.simulator.enabled && process.env['NODE_ENV'] === 'production') {
  console.warn(
    'WARNING: Order lifecycle simulator is ENABLED in production mode (SIMULATOR_ALLOW_IN_PROD=true).',
  )
}

const app = createApp({
  tokens: env.tokens,
  allowedOriginHostnames: env.allowedOriginHostnames,
  db: connection?.db,
  simulator: env.simulator,
  llmProvider: env.llmProvider,
  groq: env.groq,
  sarvam: env.sarvam,
  pricing: env.pricing,
  placeOrderConsent: env.placeOrderConsent,
  publicBaseUrl: env.publicBaseUrl,
  clientAddress: env.clientAddress,
  weatherFetch: process.env['WEATHER_SUGGESTIONS'] === 'false' ? undefined : fetch,
})

const stopAutoAdvance =
  connection && env.simulator.enabled && env.simulator.autoAdvanceSeconds
    ? startAutoAdvance(connection.db, env.simulator.autoAdvanceSeconds)
    : undefined

const activeCfg = env.llmProvider === 'sarvam' ? env.sarvam : env.groq
const server = serve({ fetch: app.fetch, port: env.port, hostname: env.host }, (info) => {
  console.log(`Twiggy Genie listening on http://${env.host}:${info.port}`)
  console.log(`  MCP endpoint: http://${env.host}:${info.port}/mcp`)
  console.log(`  Database: ${connection ? 'connected (configured)' : 'not configured (Phase 0 MCP mode)'}`)
  console.log(
    `  Genie LLM: provider=${env.llmProvider} model=${activeCfg.model} configured=${Boolean(activeCfg.apiKey)}`,
  )
  console.log(`  MCP place_order consent: ${env.placeOrderConsent}`)
  console.log(`  Simulator: ${env.simulator.enabled ? `ENABLED (/internal/simulator${env.simulator.autoAdvanceSeconds ? `, advancing every ${env.simulator.autoAdvanceSeconds}s` : ''})` : 'disabled'}`)
})

let shuttingDown = false
async function shutdown() {
  if (shuttingDown) return
  shuttingDown = true
  await stopAutoAdvance?.()
  server.close(async () => {
    await connection?.close()
    process.exit(0)
  })
  // Idle keep-alive connections would hold `close` open forever; busy ones get time to finish.
  if ('closeIdleConnections' in server) server.closeIdleConnections()
  setTimeout(() => process.exit(0), 10_000).unref()
}

for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.once(signal, () => void shutdown())
}
