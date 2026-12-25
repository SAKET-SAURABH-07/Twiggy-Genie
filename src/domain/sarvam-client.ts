import type { SarvamConfig } from '../server/env.ts'
import { AppError } from './errors.ts'
import {
  emptyLlmUsage,
  extractRetryAfterMs,
  parseProviderErrorMessage,
  parseToolArguments,
  sleepMs,
  type LlmClient,
  type LlmFunctionCall,
  type LlmInputItem,
  type LlmRequest,
  type LlmResult,
  type LlmToolDefinition,
  type LlmUsage,
} from './llm-client.ts'

export type SarvamClientOptions = {
  config: SarvamConfig
  fetchFn?: typeof fetch
  maxRetries?: number
}

/**
 * sarvam-105b is a hybrid reasoning model: hidden reasoning tokens are billed as completion tokens
 * and count against `max_tokens` (official docs). A floor of 2048 prevents reasoning from
 * exhausting the budget before any visible reply or tool call is emitted.
 */
export const SARVAM_MIN_MAX_TOKENS = 2048

type ChatMessage =
  | {
    role: 'system' | 'user' | 'assistant'
    content: string
    tool_calls?: Array<{ id: string; type: 'function'; function: { name: string; arguments: string } }>
  }
  | { role: 'tool'; tool_call_id: string; content: string }

function parseChatUsage(raw: unknown): LlmUsage {
  if (!raw || typeof raw !== 'object') return emptyLlmUsage()
  const u = raw as Record<string, unknown>
  const inputTokens =
    typeof u['prompt_tokens'] === 'number' && Number.isFinite(u['prompt_tokens'])
      ? u['prompt_tokens']
      : typeof u['input_tokens'] === 'number' && Number.isFinite(u['input_tokens'])
        ? u['input_tokens']
        : 0
  const outputTokens =
    typeof u['completion_tokens'] === 'number' && Number.isFinite(u['completion_tokens'])
      ? u['completion_tokens']
      : typeof u['output_tokens'] === 'number' && Number.isFinite(u['output_tokens'])
        ? u['output_tokens']
        : 0
  const totalTokens =
    typeof u['total_tokens'] === 'number' && Number.isFinite(u['total_tokens'])
      ? u['total_tokens']
      : inputTokens + outputTokens
  const details = u['completion_tokens_details']
  const reasoningTokens =
    details && typeof details === 'object' && typeof (details as Record<string, unknown>)['reasoning_tokens'] === 'number'
      ? ((details as Record<string, unknown>)['reasoning_tokens'] as number)
      : 0
  return { inputTokens, outputTokens, reasoningTokens, totalTokens }
}

/**
 * Converts provider-independent `LlmInputItem[]` into OpenAI-compatible Chat Completions `messages[]`.
 * Consecutive `function_call` items are grouped into a single assistant `tool_calls` message so
 * Sarvam receives strictly valid sequential/parallel tool turns.
 */
export function buildSarvamMessages(instructions: string, input: LlmInputItem[]): ChatMessage[] {
  const messages: ChatMessage[] = []
  if (instructions.trim().length > 0) {
    messages.push({ role: 'system', content: instructions })
  }

  let pendingToolCalls: Array<{ id: string; type: 'function'; function: { name: string; arguments: string } }> = []
  const flushPendingToolCalls = () => {
    if (pendingToolCalls.length > 0) {
      messages.push({ role: 'assistant', content: '', tool_calls: pendingToolCalls })
      pendingToolCalls = []
    }
  }

  for (const item of input) {
    if ('type' in item && item.type === 'function_call') {
      pendingToolCalls.push({
        id: item.call_id,
        type: 'function',
        function: { name: item.name, arguments: item.arguments || '{}' },
      })
      continue
    }
    flushPendingToolCalls()
    if ('type' in item && item.type === 'function_call_output') {
      messages.push({
        role: 'tool',
        tool_call_id: item.call_id,
        content: item.output,
      })
    } else if ('role' in item) {
      messages.push({ role: item.role, content: item.content })
    }
  }
  flushPendingToolCalls()
  return messages
}

function buildSarvamTools(tools: LlmToolDefinition[]) {
  return tools.map((t) => ({
    type: 'function' as const,
    function: {
      name: t.name,
      description: t.description,
      parameters: t.parameters,
    },
  }))
}

/**
 * Stateless adapter for Sarvam's Chat Completions API
 * (`POST https://api.sarvam.ai/v2/chat/completions`, authenticated via `api-subscription-key`).
 *
 * Security invariants:
 * - Reads API key exclusively from server-side config; never logs or returns it.
 * - Refuses to transmit a Groq key (`gsk_...`) to Sarvam.
 * - Enforces request timeouts via AbortSignal.timeout.
 * - Maps rate limits, timeouts, malformed bodies, and upstream outages to typed AppError.
 */
export function createSarvamClient(options: SarvamClientOptions): LlmClient {
  const { config } = options
  const fetchFn = options.fetchFn ?? fetch
  const maxRetries = options.maxRetries ?? 2
  const endpoint = `${config.baseUrl.replace(/\/+$/, '')}/chat/completions`

  // Provider error bodies are untrusted text; cap and redact the configured key if a provider
  // ever echoes it back so it can never reach logs, SSE error events, or the client.
  const providerErrorMessage = (raw: string, fallback: string): string => {
    const msg = parseProviderErrorMessage(raw, fallback)
    return config.apiKey ? msg.split(config.apiKey).join('[REDACTED]') : msg
  }

  const parseCompletedPayload = (data: unknown): LlmResult => {
    if (!data || typeof data !== 'object') {
      throw new AppError(502, 'SARVAM_MALFORMED_RESPONSE', 'Sarvam returned an invalid response payload.')
    }
    const obj = data as Record<string, unknown>
    if (obj['error'] && !Array.isArray(obj['choices'])) {
      throw new AppError(
        502,
        'LLM_PROVIDER_ERROR',
        providerErrorMessage(JSON.stringify(obj), 'Sarvam returned an error response.'),
      )
    }
    const choices = obj['choices']
    if (!Array.isArray(choices) || choices.length === 0) {
      throw new AppError(502, 'SARVAM_MALFORMED_RESPONSE', 'Sarvam response is missing choices.')
    }
    const first = choices[0] as Record<string, unknown>
    const message = first?.['message'] as Record<string, unknown> | undefined
    if (!message || typeof message !== 'object') {
      throw new AppError(502, 'SARVAM_MALFORMED_RESPONSE', 'Sarvam response choice is missing message.')
    }

    const text = typeof message['content'] === 'string' ? message['content'] : ''
    const rawToolCalls = Array.isArray(message['tool_calls']) ? message['tool_calls'] : []
    const functionCalls: LlmFunctionCall[] = []
    for (const tc of rawToolCalls) {
      if (!tc || typeof tc !== 'object') continue
      const rec = tc as Record<string, unknown>
      const fn = rec['function'] as Record<string, unknown> | undefined
      const callId = typeof rec['id'] === 'string' ? rec['id'] : ''
      const name = typeof fn?.['name'] === 'string' ? fn['name'] : ''
      if (callId && name) {
        functionCalls.push({ callId, name, ...parseToolArguments(fn?.['arguments']) })
      }
    }

    return {
      id: typeof obj['id'] === 'string' ? obj['id'] : '',
      status: typeof first['finish_reason'] === 'string' ? first['finish_reason'] : 'completed',
      model: typeof obj['model'] === 'string' ? obj['model'] : config.model,
      text,
      functionCalls,
      usage: parseChatUsage(obj['usage']),
    }
  }

  return {
    provider: 'sarvam',
    recoveryModel: config.recoveryModel === undefined ? config.model : config.recoveryModel,

    isConfigured(): boolean {
      return typeof config.apiKey === 'string' && config.apiKey.length > 0 && !config.apiKey.startsWith('gsk_')
    },

    getModel(): string {
      return config.model
    },

    async createResponse(params: LlmRequest): Promise<LlmResult> {
      if (!config.apiKey) {
        throw new AppError(
          503,
          'LLM_NOT_CONFIGURED',
          'Sarvam API key is not configured on this server. Set SARVAM_API_KEY in server environment.',
        )
      }
      if (config.apiKey.startsWith('gsk_')) {
        throw new AppError(
          503,
          'LLM_PROVIDER_KEY_MISMATCH',
          'Refusing to send a Groq API key (gsk_...) to the Sarvam endpoint. Configure SARVAM_API_KEY separately.',
        )
      }

      const recovering = params.purpose === 'recovery'
      const model = recovering ? config.recoveryModel ?? config.model : config.model
      const wantStream = typeof params.onTextDelta === 'function'
      const maxTokens = Math.max(params.maxOutputTokens ?? SARVAM_MIN_MAX_TOKENS, SARVAM_MIN_MAX_TOKENS)
      const bodyPayload: Record<string, unknown> = {
        model,
        messages: buildSarvamMessages(params.instructions, params.input),
        max_tokens: maxTokens,
      }
      // The conversations model never reasons, so the setting is left out for any separate recovery model.
      if (config.reasoningEffort && model === config.model) {
        // Sarvam switches reasoning off with an explicit null, not with a string.
        bodyPayload['reasoning_effort'] = config.reasoningEffort === 'none' ? null : config.reasoningEffort
      }
      if (params.temperature !== undefined) {
        bodyPayload['temperature'] = params.temperature
      }
      if (!recovering && params.tools && params.tools.length > 0) {
        bodyPayload['tools'] = buildSarvamTools(params.tools)
        bodyPayload['tool_choice'] = 'auto'
      }
      if (wantStream) {
        bodyPayload['stream'] = true
        bodyPayload['stream_options'] = { include_usage: true }
      }

      let lastError: AppError | null = null
      for (let attempt = 0; attempt <= maxRetries; attempt++) {
        let response: Response
        try {
          response = await fetchFn(endpoint, {
            method: 'POST',
            headers: {
              'api-subscription-key': config.apiKey,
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
            ? new AppError(504, 'LLM_TIMEOUT', 'Sarvam request timed out. Please try again.')
            : new AppError(502, 'LLM_UNAVAILABLE', 'Could not reach the Sarvam API right now.')
          if (attempt < maxRetries && !isTimeout) {
            await sleepMs(250 * 2 ** attempt)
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
            providerErrorMessage(raw, 'Sarvam rate limit reached. Please retry in a moment.'),
          )
          if (attempt < maxRetries) {
            await sleepMs(Math.min(retryMs, 5_000))
            continue
          }
          throw lastError
        }

        if (response.status >= 500) {
          const raw = await response.text().catch(() => '')
          lastError = new AppError(
            502,
            'LLM_PROVIDER_ERROR',
            providerErrorMessage(raw, `Sarvam provider error (HTTP ${response.status}).`),
          )
          if (attempt < maxRetries) {
            await sleepMs(300 * 2 ** attempt)
            continue
          }
          throw lastError
        }

        if (!response.ok) {
          const raw = await response.text().catch(() => '')
          throw new AppError(
            response.status === 401 || response.status === 403 ? 502 : 400,
            'LLM_REQUEST_FAILED',
            providerErrorMessage(raw, `Sarvam rejected the request (HTTP ${response.status}).`),
          )
        }

        const contentType = response.headers.get('content-type') ?? ''
        if (wantStream && contentType.includes('text/event-stream') && response.body) {
          const reader = response.body.getReader()
          const decoder = new TextDecoder()
          let buffer = ''
          let id = ''
          let servedBy = model
          // Until the provider says how the reply ended, it has not ended properly.
          let status = 'interrupted'
          let streamedText = ''
          let usage: LlmUsage = emptyLlmUsage()
          const toolAcc = new Map<number, { id: string; name: string; args: string }>()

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
            if (evt['error']) {
              throw new AppError(
                502,
                'LLM_PROVIDER_ERROR',
                providerErrorMessage(payloadStr, 'Sarvam stream returned an error event.'),
              )
            }
            if (typeof evt['id'] === 'string' && !id) id = evt['id']
            if (typeof evt['model'] === 'string') servedBy = evt['model']
            if (evt['usage']) usage = parseChatUsage(evt['usage'])

            const choices = evt['choices']
            if (!Array.isArray(choices) || choices.length === 0) return
            const c0 = choices[0] as Record<string, unknown>
            if (typeof c0['finish_reason'] === 'string') status = c0['finish_reason']
            const delta = c0['delta'] as Record<string, unknown> | undefined
            if (!delta) return

            // Only `content` is user-visible. `reasoning_content` (thinking tokens) is deliberately
            // ignored so hidden reasoning can never reach the customer.
            if (typeof delta['content'] === 'string' && delta['content'].length > 0) {
              streamedText += delta['content']
              await params.onTextDelta?.(delta['content'])
            }

            if (Array.isArray(delta['tool_calls'])) {
              for (const rawTc of delta['tool_calls']) {
                if (!rawTc || typeof rawTc !== 'object') continue
                const tc = rawTc as Record<string, unknown>
                const idx = typeof tc['index'] === 'number' ? tc['index'] : 0
                const existing = toolAcc.get(idx) ?? { id: '', name: '', args: '' }
                if (typeof tc['id'] === 'string' && tc['id'].length > 0) existing.id = tc['id']
                const fn = tc['function'] as Record<string, unknown> | undefined
                if (typeof fn?.['name'] === 'string' && fn['name'].length > 0) existing.name += fn['name']
                if (typeof fn?.['arguments'] === 'string') existing.args += fn['arguments']
                toolAcc.set(idx, existing)
              }
            }
          }

          try {
            while (true) {
              // A lost connection ends the reply here; what arrived is returned as interrupted.
              const { done, value } = await reader.read().catch(() => ({ done: true as const, value: undefined }))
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
            throw new AppError(502, 'LLM_STREAM_ERROR', 'Failed while reading Sarvam response stream.')
          }

          const functionCalls: LlmFunctionCall[] = []
          for (const idx of [...toolAcc.keys()].sort((a, b) => a - b)) {
            const entry = toolAcc.get(idx)!
            // A call without its name or id is not whole, and neither is the reply it belongs to.
            if (!entry.id || !entry.name) {
              status = 'interrupted'
              continue
            }
            functionCalls.push({ callId: entry.id, name: entry.name, ...parseToolArguments(entry.args) })
          }

          return { id, status, model: servedBy, text: streamedText, functionCalls, usage }
        }

        const rawText = await response.text().catch(() => null)
        if (rawText === null) return { id: '', status: 'interrupted', model, text: '', functionCalls: [], usage: emptyLlmUsage() }
        let parsedJson: unknown
        try {
          parsedJson = JSON.parse(rawText)
        } catch {
          throw new AppError(502, 'SARVAM_MALFORMED_RESPONSE', 'Sarvam returned non-JSON response body.')
        }
        return parseCompletedPayload(parsedJson)
      }

      throw lastError ?? new AppError(502, 'LLM_UNAVAILABLE', 'Sarvam request failed.')
    },
  }
}
