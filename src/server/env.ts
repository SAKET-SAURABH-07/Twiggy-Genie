import * as z from 'zod'
import type { ClientAddressConfig } from '../api/client-ip.ts'
import { requireDatabaseUrl } from '../db/env.ts'
import type { LlmPricing } from '../domain/genie-service.ts'
import type { LlmProviderName } from '../domain/llm-client.ts'
import type { PlaceOrderConsent } from '../mcp/tools.ts'
import { loadSimulatorConfig, type SimulatorConfig } from '../domain/simulator-service.ts'

const tokenRecords = z.array(
  z.strictObject({
    token_hash: z.string().regex(/^[0-9a-f]{64}$/),
    user_id: z.string().min(1),
    expires_at: z.iso.datetime(),
    revoked_at: z.iso.datetime().nullable().optional(),
  }),
)

export type GroqConfig = {
  apiKey?: string
  model: string
  baseUrl: string
  timeoutMs: number
  maxToolIterations: number
}

export function loadGroqConfig(source: NodeJS.ProcessEnv = process.env): GroqConfig {
  const rawKey = source['GROQ_API_KEY']?.trim()
  const rawModel = source['GROQ_MODEL']?.trim()
  const rawBaseUrl = source['GROQ_BASE_URL']?.trim()
  const rawTimeout = source['GROQ_TIMEOUT_MS']?.trim()
  const rawMaxIter = source['GROQ_MAX_TOOL_ITERATIONS']?.trim()

  const baseUrl = (rawBaseUrl && rawBaseUrl.length > 0 ? rawBaseUrl : 'https://api.groq.com/openai/v1').replace(/\/+$/, '')
  if (!URL.canParse(baseUrl) || (!baseUrl.startsWith('https://') && !baseUrl.startsWith('http://'))) {
    throw new Error('Invalid GROQ_BASE_URL')
  }

  let timeoutMs = 45_000
  if (rawTimeout) {
    const parsed = Number(rawTimeout)
    if (!Number.isInteger(parsed) || parsed < 1_000 || parsed > 180_000) {
      throw new Error('Invalid GROQ_TIMEOUT_MS')
    }
    timeoutMs = parsed
  }

  let maxToolIterations = 8
  if (rawMaxIter) {
    const parsed = Number(rawMaxIter)
    if (!Number.isInteger(parsed) || parsed < 1 || parsed > 20) {
      throw new Error('Invalid GROQ_MAX_TOOL_ITERATIONS')
    }
    maxToolIterations = parsed
  }

  return {
    apiKey: rawKey && rawKey.length > 0 ? rawKey : undefined,
    model: rawModel && rawModel.length > 0 ? rawModel : 'openai/gpt-oss-120b',
    baseUrl,
    timeoutMs,
    maxToolIterations,
  }
}

export type SarvamReasoningEffort = 'none' | 'low' | 'medium' | 'high'

export type SarvamConfig = {
  apiKey?: string
  model: string
  /** Rewrites a reply that stopped early, without tools. Null switches that off; unset means `model`. */
  recoveryModel?: string | null
  /** Hidden reasoning is billed as output and adds delay; undefined keeps the provider's default. */
  reasoningEffort?: SarvamReasoningEffort
  baseUrl: string
  timeoutMs: number
  maxToolIterations: number
}

export function loadLlmProvider(source: NodeJS.ProcessEnv = process.env): LlmProviderName {
  const raw = source['LLM_PROVIDER']?.trim().toLowerCase()
  if (!raw) return 'groq'
  if (raw === 'groq' || raw === 'sarvam') return raw
  throw new Error('Invalid LLM_PROVIDER (expected "groq" or "sarvam")')
}

export function loadSarvamConfig(source: NodeJS.ProcessEnv = process.env): SarvamConfig {
  const rawKey = source['SARVAM_API_KEY']?.trim()
  const rawModel = source['SARVAM_MODEL']?.trim()
  const rawBaseUrl = source['SARVAM_BASE_URL']?.trim()
  const rawTimeout = source['SARVAM_TIMEOUT_MS']?.trim()
  const rawMaxIter = source['SARVAM_MAX_TOOL_ITERATIONS']?.trim()

  const baseUrl = (rawBaseUrl && rawBaseUrl.length > 0 ? rawBaseUrl : 'https://api.sarvam.ai/v2').replace(/\/+$/, '')
  if (!URL.canParse(baseUrl) || (!baseUrl.startsWith('https://') && !baseUrl.startsWith('http://'))) {
    throw new Error('Invalid SARVAM_BASE_URL')
  }

  let timeoutMs = 45_000
  if (rawTimeout) {
    const parsed = Number(rawTimeout)
    if (!Number.isInteger(parsed) || parsed < 1_000 || parsed > 180_000) {
      throw new Error('Invalid SARVAM_TIMEOUT_MS')
    }
    timeoutMs = parsed
  }

  let maxToolIterations = 8
  if (rawMaxIter) {
    const parsed = Number(rawMaxIter)
    if (!Number.isInteger(parsed) || parsed < 1 || parsed > 20) {
      throw new Error('Invalid SARVAM_MAX_TOOL_ITERATIONS')
    }
    maxToolIterations = parsed
  }

  const recoveryModel = source['SARVAM_RECOVERY_MODEL']?.trim() || 'sarvam-105b-conversations'
  if (!/^[\w.-]+$/.test(recoveryModel)) throw new Error('Invalid SARVAM_RECOVERY_MODEL (expected a model name or off)')

  const rawEffort = source['SARVAM_REASONING_EFFORT']?.trim().toLowerCase()
  if (rawEffort && !['none', 'low', 'medium', 'high'].includes(rawEffort)) {
    throw new Error('Invalid SARVAM_REASONING_EFFORT (expected none, low, medium or high)')
  }

  return {
    apiKey: rawKey && rawKey.length > 0 ? rawKey : undefined,
    ...(rawEffort ? { reasoningEffort: rawEffort as SarvamReasoningEffort } : {}),
    model: rawModel && rawModel.length > 0 ? rawModel : 'sarvam-105b',
    recoveryModel: recoveryModel.toLowerCase() === 'off' ? null : recoveryModel,
    baseUrl,
    timeoutMs,
    maxToolIterations,
  }
}

/**
 * Price per million tokens for cost reporting. Explicit settings win. The only built-in rate is Groq's
 * published gpt-oss-120b price; anything else is reported as unknown rather than guessed.
 */
export function loadLlmPricing(source: NodeJS.ProcessEnv, provider: LlmProviderName, model: string): LlmPricing | null {
  const input = source['LLM_PRICE_INPUT_PER_M']?.trim()
  const output = source['LLM_PRICE_OUTPUT_PER_M']?.trim()
  if (input || output) {
    const inputPerMillion = Number(input)
    const outputPerMillion = Number(output)
    if (!input || !output || !(inputPerMillion >= 0) || !(outputPerMillion >= 0)) {
      throw new Error('Set both LLM_PRICE_INPUT_PER_M and LLM_PRICE_OUTPUT_PER_M to numbers.')
    }
    return { inputPerMillion, outputPerMillion, currency: source['LLM_PRICE_CURRENCY']?.trim().toUpperCase() || 'USD' }
  }
  if (provider === 'groq' && model === 'openai/gpt-oss-120b') {
    return { inputPerMillion: 0.15, outputPerMillion: 0.6, currency: 'USD' }
  }
  return null
}

export function loadPlaceOrderConsent(source: NodeJS.ProcessEnv): PlaceOrderConsent {
  const raw = source['MCP_PLACE_ORDER_CONSENT']?.trim().toLowerCase() || 'client'
  if (raw === 'app' || raw === 'client') return raw
  throw new Error('Invalid MCP_PLACE_ORDER_CONSENT (expected "app" or "client")')
}

function loadPublicBaseUrl(source: NodeJS.ProcessEnv): string | undefined {
  // Render sets RENDER_EXTERNAL_URL on every web service.
  const raw = (source['PUBLIC_BASE_URL'] ?? source['RENDER_EXTERNAL_URL'])?.trim()
  if (!raw) return undefined
  if (!/^https?:\/\//.test(raw) || !URL.canParse(raw)) throw new Error('Invalid PUBLIC_BASE_URL')
  return new URL(raw).origin
}

function loadClientAddress(source: NodeJS.ProcessEnv): ClientAddressConfig {
  const header = source['TRUSTED_CLIENT_IP_HEADER']?.trim().toLowerCase()
  if (header && !/^[a-z0-9-]+$/.test(header)) throw new Error('Invalid TRUSTED_CLIENT_IP_HEADER (expected one header name)')
  return { sharedProxy: Boolean(source['RENDER_EXTERNAL_URL']?.trim()), ...(header ? { trustedHeader: header } : {}) }
}

export type Env = ReturnType<typeof loadEnv>

export function loadEnv(source: NodeJS.ProcessEnv = process.env) {
  const required = (name: string) => {
    const value = source[name]
    if (value === undefined) throw new Error(`Missing required environment variable: ${name}`)
    return value
  }
  const port = Number(required('PORT'))
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error('Invalid PORT')

  let tokens
  try {
    // Static records are only a stand-in for a server without a database.
    const raw = source['DATABASE_URL']?.trim() ? (source['AUTH_TOKENS']?.trim() || '[]') : required('AUTH_TOKENS')
    tokens = tokenRecords.parse(JSON.parse(raw))
  } catch (e) {
    if (e instanceof Error && e.message.startsWith('Missing')) throw e
    throw new Error('Invalid AUTH_TOKENS') // never print the value
  }

  // Full origins in the env var; MCP compares hostnames only. Empty = no browser origin allowed.
  const allowedOriginHostnames = required('ALLOWED_ORIGINS')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)
    .map((origin) => {
      const hostname = URL.canParse(origin) ? new URL(origin).hostname : ''
      if (!hostname) throw new Error('Invalid ALLOWED_ORIGINS')
      return hostname
    })

  const rawDatabaseUrl = source['DATABASE_URL']
  const databaseUrl =
    rawDatabaseUrl !== undefined && rawDatabaseUrl.trim() !== ''
      ? requireDatabaseUrl(rawDatabaseUrl)
      : undefined

  const simulator: SimulatorConfig = loadSimulatorConfig(source)
  const llmProvider: LlmProviderName = loadLlmProvider(source)
  const groq: GroqConfig = loadGroqConfig(source)
  const sarvam: SarvamConfig = loadSarvamConfig(source)

  return {
    port,
    host: source['HOST'] ?? '127.0.0.1',
    tokens,
    allowedOriginHostnames,
    databaseUrl,
    simulator,
    llmProvider,
    groq,
    sarvam,
    pricing: loadLlmPricing(source, llmProvider, llmProvider === 'sarvam' ? sarvam.model : groq.model),
    placeOrderConsent: loadPlaceOrderConsent(source),
    publicBaseUrl: loadPublicBaseUrl(source),
    clientAddress: loadClientAddress(source),
  }
}
