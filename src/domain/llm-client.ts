export type LlmProviderName = 'groq' | 'sarvam'

export type LlmToolDefinition = {
  type: 'function'
  name: string
  description: string
  parameters: Record<string, unknown>
}

export type LlmInputItem =
  | { role: 'user' | 'assistant' | 'system'; content: string }
  | { type: 'function_call'; call_id: string; name: string; arguments: string }
  | { type: 'function_call_output'; call_id: string; output: string }

export type LlmFunctionCall = {
  callId: string
  name: string
  argumentsRaw: string
  argumentsParsed: Record<string, unknown>
}

export type LlmUsage = {
  inputTokens: number
  outputTokens: number
  reasoningTokens: number
  totalTokens: number
}

export type LlmResult = {
  id: string
  status: string
  model: string
  text: string
  functionCalls: LlmFunctionCall[]
  usage: LlmUsage
}

export type LlmRequest = {
  instructions: string
  input: LlmInputItem[]
  tools?: LlmToolDefinition[]
  maxOutputTokens?: number
  temperature?: number
  onTextDelta?: (delta: string) => void | Promise<void>
}

export type LlmClient = {
  readonly provider: LlmProviderName
  isConfigured(): boolean
  getModel(): string
  createResponse(params: LlmRequest): Promise<LlmResult>
}

export function emptyLlmUsage(): LlmUsage {
  return { inputTokens: 0, outputTokens: 0, reasoningTokens: 0, totalTokens: 0 }
}

export function parseToolArguments(raw: unknown): { argumentsRaw: string; argumentsParsed: Record<string, unknown> } {
  if (typeof raw === 'string') {
    const trimmed = raw.trim()
    if (!trimmed) return { argumentsRaw: '{}', argumentsParsed: {} }
    try {
      const parsed = JSON.parse(trimmed)
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return { argumentsRaw: trimmed, argumentsParsed: parsed as Record<string, unknown> }
      }
      return { argumentsRaw: '{}', argumentsParsed: {} }
    } catch {
      return { argumentsRaw: trimmed, argumentsParsed: {} }
    }
  }
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    return { argumentsRaw: JSON.stringify(raw), argumentsParsed: raw as Record<string, unknown> }
  }
  return { argumentsRaw: '{}', argumentsParsed: {} }
}

export function extractRetryAfterMs(header: string | null): number | null {
  if (!header) return null
  const seconds = Number(header)
  if (Number.isFinite(seconds) && seconds >= 0) {
    return Math.min(seconds * 1000, 10_000)
  }
  const dateMs = Date.parse(header)
  if (Number.isFinite(dateMs)) {
    return Math.min(Math.max(0, dateMs - Date.now()), 10_000)
  }
  return null
}

export function parseProviderErrorMessage(body: string, fallback: string): string {
  try {
    const parsed = JSON.parse(body) as { error?: { message?: unknown }; message?: unknown }
    if (typeof parsed?.error?.message === 'string' && parsed.error.message.trim().length > 0) {
      return parsed.error.message.slice(0, 300)
    }
    if (typeof parsed?.message === 'string' && parsed.message.trim().length > 0) {
      return parsed.message.slice(0, 300)
    }
  } catch {
    // Use fallback.
  }
  return fallback
}

export function sleepMs(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

