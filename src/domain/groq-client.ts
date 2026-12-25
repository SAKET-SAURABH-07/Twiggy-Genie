import type { GroqConfig } from '../server/env.ts'
import { AppError } from './errors.ts'
import type { LlmClient, LlmInputItem, LlmRequest, LlmResult, LlmToolDefinition, LlmUsage, LlmFunctionCall } from './llm-client.ts'

export type ResponsesToolDefinition = LlmToolDefinition
export type ResponsesInputItem = LlmInputItem
export type ResponsesFunctionCall = LlmFunctionCall
export type ResponsesUsage = LlmUsage
export type ResponsesResult = LlmResult

export type GroqClientOptions = {
  config: GroqConfig
  fetchFn?: typeof fetch
  maxRetries?: number
}

function emptyUsage(): ResponsesUsage {
  return { inputTokens: 0, outputTokens: 0, reasoningTokens: 0, totalTokens: 0 }
}

function parseUsage(raw: unknown): ResponsesUsage {
  if (!raw || typeof raw !== 'object') return emptyUsage()
  const u = raw as Record<string, unknown>
  const inputTokens = typeof u['input_tokens'] === 'number' && Number.isFinite(u['input_tokens']) ? u['input_tokens'] : 0
  const outputTokens = typeof u['output_tokens'] === 'number' && Number.isFinite(u['output_tokens']) ? u['output_tokens'] : 0
  const totalTokens = typeof u['total_tokens'] === 'number' && Number.isFinite(u['total_tokens'])
    ? u['total_tokens']
    : inputTokens + outputTokens
  const details = u['output_tokens_details']
  const reasoningTokens =
    details && typeof details === 'object' && typeof (details as Record<string, unknown>)['reasoning_tokens'] === 'number'
      ? ((details as Record<string, unknown>)['reasoning_tokens'] as number)
      : 0
  return { inputTokens, outputTokens, reasoningTokens, totalTokens }
}

function parseArgsObject(raw: unknown): { argumentsRaw: string; argumentsParsed: Record<string, unknown> } {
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

function extractRetryAfterMs(header: string | null): number | null {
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

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function parseErrorMessage(body: string, fallback: string): string {
  try {
    const parsed = JSON.parse(body) as { error?: { message?: unknown } }
    if (typeof parsed?.error?.message === 'string' && parsed.error.message.trim().length > 0) {
      return parsed.error.message.slice(0, 300)
    }
  } catch {
    // Use fallback.
  }
  return fallback
}

/**
 * Stateless OpenAI-compatible Responses API client for Groq.
 *
 * Security invariants:
 * - Reads API key exclusively from server-side config; never logs or returns it.
 * - Enforces request timeouts via AbortSignal.timeout.
 * - Maps rate limits, timeouts, malformed bodies, and upstream outages to typed AppError.
 */
export function createGroqClient(options: GroqClientOptions): LlmClient & { createResponse(params: LlmRequest): Promise<LlmResult> } {
  const { config } = options
  const fetchFn = options.fetchFn ?? fetch
  const maxRetries = options.maxRetries ?? 2
  const endpoint = `${config.baseUrl.replace(/\/+$/, '')}/responses`

  const parseCompletedPayload = (data: unknown): ResponsesResult => {
    if (!data || typeof data !== 'object') {
      throw new AppError(502, 'GROQ_MALFORMED_RESPONSE', 'Groq returned an invalid response payload.')
    }
    const obj = data as Record<string, unknown>
    const output = obj['output']
    if (!Array.isArray(output)) {
      throw new AppError(502, 'GROQ_MALFORMED_RESPONSE', 'Groq response is missing output items.')
    }

    const textParts: string[] = []
    const functionCalls: ResponsesFunctionCall[] = []

    for (const item of output) {
      if (!item || typeof item !== 'object') continue
      const rec = item as Record<string, unknown>
      const type = rec['type']
      if (type === 'function_call') {
        const name = typeof rec['name'] === 'string' ? rec['name'] : ''
        const callId = typeof rec['call_id'] === 'string' ? rec['call_id'] : ''
        if (name && callId) {
          const parsed = parseArgsObject(rec['arguments'])
          functionCalls.push({ callId, name, ...parsed })
        }
      } else if (type === 'message') {
        const content = rec['content']
        if (Array.isArray(content)) {
          for (const part of content) {
            if (!part || typeof part !== 'object') continue
            const p = part as Record<string, unknown>
            if ((p['type'] === 'output_text' || p['type'] === 'text') && typeof p['text'] === 'string') {
              textParts.push(p['text'])
            }
          }
        } else if (typeof content === 'string') {
          textParts.push(content)
        }
      }
    }

    return {
      id: typeof obj['id'] === 'string' ? obj['id'] : '',
      status: typeof obj['status'] === 'string' ? obj['status'] : 'completed',
      model: typeof obj['model'] === 'string' ? obj['model'] : config.model,
      text: textParts.join(''),
      functionCalls,
      usage: parseUsage(obj['usage']),
    }
  }

  return {
    provider: 'groq',

    isConfigured(): boolean {
      return typeof config.apiKey === 'string' && config.apiKey.length > 0 && !(config.apiKey.startsWith('sk_') && !config.apiKey.startsWith('gsk_'))
    },

    getModel(): string {
      return config.model
    },

    async createResponse(params: {
      instructions: string
      input: ResponsesInputItem[]
      tools?: ResponsesToolDefinition[]
      maxOutputTokens?: number
      temperature?: number
      onTextDelta?: (delta: string) => void | Promise<void>
    }): Promise<ResponsesResult> {
      if (!config.apiKey) {
        throw new AppError(
          503,
          'LLM_NOT_CONFIGURED',
          'Groq API key is not configured on this server. Set GROQ_API_KEY in server environment.',
        )
      }
      if (config.apiKey.startsWith('sk_') && !config.apiKey.startsWith('gsk_')) {
        throw new AppError(
          503,
          'LLM_PROVIDER_KEY_MISMATCH',
          'Refusing to send a non-Groq API key (sk_...) to the Groq endpoint. Move Sarvam keys to SARVAM_API_KEY and set LLM_PROVIDER=sarvam.',
        )
      }

      const wantStream = typeof params.onTextDelta === 'function'
      const bodyPayload: Record<string, unknown> = {
        model: config.model,
        instructions: params.instructions,
        input: params.input,
        store: false,
        max_output_tokens: params.maxOutputTokens ?? 1024,
      }
      if (params.temperature !== undefined) {
        bodyPayload['temperature'] = params.temperature
      }
      if (params.tools && params.tools.length > 0) {
        bodyPayload['tools'] = params.tools
        bodyPayload['tool_choice'] = 'auto'
      }
      if (wantStream) {
        bodyPayload['stream'] = true
      }

      let lastError: AppError | null = null
      for (let attempt = 0; attempt <= maxRetries; attempt++) {
        let response: Response
        try {
          response = await fetchFn(endpoint, {
            method: 'POST',
            headers: {
              Authorization: `Bearer ${config.apiKey}`,
              'Content-Type': 'application/json',
              Accept: wantStream ? 'text/event-stream, application/json' : 'application/json',
            },
            body: JSON.stringify(bodyPayload),
            signal: AbortSignal.timeout(config.timeoutMs),
          })
        } catch (error) {
          const isTimeout =
            (error instanceof DOMException && error.name === 'TimeoutError') ||
            (error instanceof Error && error.name === 'TimeoutError')
          lastError = isTimeout
            ? new AppError(504, 'LLM_TIMEOUT', 'Groq request timed out. Please try again.')
            : new AppError(502, 'LLM_UNAVAILABLE', 'Could not reach the Groq API right now.')
          if (attempt < maxRetries && !isTimeout) {
            await sleep(250 * 2 ** attempt)
            continue
          }
          throw lastError
        }

        if (response.status === 429) {
          const retryMs = extractRetryAfterMs(response.headers.get('retry-after')) ?? 500 * 2 ** attempt
          const raw = await response.text().catch(() => '')
          lastError = new AppError(
            429,
            'LLM_RATE_LIMITED',
            parseErrorMessage(raw, 'Groq rate limit reached. Please retry in a moment.'),
          )
          if (attempt < maxRetries) {
            await sleep(Math.min(retryMs, 5_000))
            continue
          }
          throw lastError
        }

        if (response.status >= 500) {
          const raw = await response.text().catch(() => '')
          lastError = new AppError(
            502,
            'LLM_PROVIDER_ERROR',
            parseErrorMessage(raw, `Groq provider error (HTTP ${response.status}).`),
          )
          if (attempt < maxRetries) {
            await sleep(300 * 2 ** attempt)
            continue
          }
          throw lastError
        }

        if (!response.ok) {
          const raw = await response.text().catch(() => '')
          const msg = parseErrorMessage(raw, `Groq rejected the request (HTTP ${response.status}).`)
          // Groq models occasionally emit a malformed tool-call argument type (e.g. number for boolean)
          // which triggers a transient HTTP 400 "Tool call validation failed". Retry once cleanly.
          if (response.status === 400 && /tool call validation failed/i.test(msg) && attempt < maxRetries) {
            lastError = new AppError(502, 'LLM_TOOL_VALIDATION_ERROR', msg)
            await sleep(250 * 2 ** attempt)
            continue
          }
          throw new AppError(
            response.status === 401 || response.status === 403 ? 502 : 400,
            'LLM_REQUEST_FAILED',
            msg,
          )
        }

        const contentType = response.headers.get('content-type') ?? ''
        if (wantStream && contentType.includes('text/event-stream') && response.body) {
          const reader = response.body.getReader()
          const decoder = new TextDecoder()
          let buffer = ''
          let streamedText = ''
          let finalResponse: unknown = null
          const streamedCalls: ResponsesFunctionCall[] = []

          const handleLine = async (line: string): Promise<void> => {
            if (!line.startsWith('data:')) return
            const payloadStr = line.slice(5).trim()
            if (!payloadStr || payloadStr === '[DONE]') return
            let evt: Record<string, unknown>
            try {
              evt = JSON.parse(payloadStr) as Record<string, unknown>
            } catch {
              return
            }
            const type = evt['type']
            if (type === 'response.output_text.delta' && typeof evt['delta'] === 'string') {
              streamedText += evt['delta']
              await params.onTextDelta?.(evt['delta'])
            } else if (type === 'response.output_item.done' && evt['item'] && typeof evt['item'] === 'object') {
              const item = evt['item'] as Record<string, unknown>
              if (item['type'] === 'function_call') {
                const name = typeof item['name'] === 'string' ? item['name'] : ''
                const callId = typeof item['call_id'] === 'string' ? item['call_id'] : ''
                if (name && callId) {
                  streamedCalls.push({ callId, name, ...parseArgsObject(item['arguments']) })
                }
              }
            } else if (type === 'response.completed' && evt['response']) {
              finalResponse = evt['response']
            } else if (type === 'response.failed' || type === 'error') {
              throw new AppError(502, 'LLM_STREAM_ERROR', 'Groq streaming response failed.')
            }
          }

          try {
            while (true) {
              const { done, value } = await reader.read()
              if (done) break
              buffer += decoder.decode(value, { stream: true })
              const lines = buffer.split(/\r?\n/)
              buffer = lines.pop() ?? ''
              for (const line of lines) {
                await handleLine(line)
              }
            }
            // Flush the final line when the stream does not end with a newline.
            buffer += decoder.decode()
            if (buffer.length > 0) {
              for (const line of buffer.split(/\r?\n/)) {
                await handleLine(line)
              }
            }
          } catch (error) {
            if (error instanceof AppError) throw error
            throw new AppError(502, 'LLM_STREAM_ERROR', 'Failed while reading Groq response stream.')
          }

          if (finalResponse) {
            const parsed = parseCompletedPayload(finalResponse)
            if (!parsed.text && streamedText) parsed.text = streamedText
            if (parsed.functionCalls.length === 0 && streamedCalls.length > 0) {
              parsed.functionCalls = streamedCalls
            }
            return parsed
          }
          return {
            id: '',
            status: 'completed',
            model: config.model,
            text: streamedText,
            functionCalls: streamedCalls,
            usage: emptyUsage(),
          }
        }

        const rawText = await response.text()
        let parsedJson: unknown
        try {
          parsedJson = JSON.parse(rawText)
        } catch {
          throw new AppError(502, 'GROQ_MALFORMED_RESPONSE', 'Groq returned non-JSON response body.')
        }
        return parseCompletedPayload(parsedJson)
      }

      throw lastError ?? new AppError(502, 'LLM_UNAVAILABLE', 'Groq request failed.')
    },
  }
}

export type GroqClient = ReturnType<typeof createGroqClient>
