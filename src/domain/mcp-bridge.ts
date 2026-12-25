import { AppError } from './errors.ts'
import { sanitizeToolCallMetadata } from './tool-call-metadata.ts'

export type McpToolDefinition = {
  name: string
  description: string
  inputSchema: Record<string, unknown>
}

export type McpToolCallResult = {
  ok: boolean
  isError: boolean
  contentText: string
  structured: unknown
  errorCode?: string
  errorMessage?: string
}

export type McpBridgeFetch = (input: Request) => Promise<Response>

export type McpBridgeOptions = {
  /** Base endpoint URL for MCP JSON-RPC requests (default: http://127.0.0.1/mcp). */
  endpointUrl?: string
  /** Optional in-process handler fetch (e.g. Hono `app.fetch`) so no public URL is required. */
  fetchFn?: McpBridgeFetch
  /** Per-request authenticated user bearer token (`tg_...`). Never cached, logged, or persisted. */
  bearerToken: string
  /** Tools forbidden from autonomous LLM invocation (defense-in-depth consent guard). */
  blockedTools?: readonly string[]
  /** Per-call timeout in milliseconds. */
  timeoutMs?: number
}

const DEFAULT_BLOCKED_TOOLS = ['place_order'] as const

type JsonRpcResponse = {
  jsonrpc?: string
  id?: number | string | null
  result?: unknown
  error?: { code?: number; message?: string; data?: unknown }
}

/**
 * Parses either a plain JSON response or an MCP Streamable HTTP SSE response
 * containing `data: {...}` JSON-RPC payload lines.
 */
async function parseJsonRpcBody(response: Response): Promise<JsonRpcResponse> {
  const contentType = response.headers.get('content-type') ?? ''
  const raw = await response.text()
  if (raw.trim().length === 0) {
    throw new AppError(502, 'MCP_EMPTY_RESPONSE', 'MCP server returned an empty response.')
  }
  if (contentType.includes('text/event-stream')) {
    const dataLines = raw
      .split(/\r?\n/)
      .filter((line) => line.startsWith('data:'))
      .map((line) => line.slice(5).trim())
      .filter((line) => line.length > 0 && line !== '[DONE]')
    for (let i = dataLines.length - 1; i >= 0; i--) {
      try {
        const parsed = JSON.parse(dataLines[i]!) as JsonRpcResponse
        if (parsed && typeof parsed === 'object' && ('result' in parsed || 'error' in parsed)) {
          return parsed
        }
      } catch {
        // Keep checking earlier SSE data lines.
      }
    }
    throw new AppError(502, 'MCP_MALFORMED_SSE', 'MCP server returned an unreadable SSE payload.')
  }
  try {
    return JSON.parse(raw) as JsonRpcResponse
  } catch {
    throw new AppError(502, 'MCP_MALFORMED_JSON', 'MCP server returned invalid JSON.')
  }
}

/**
 * Per-user, stateless MCP Streamable HTTP client bridge.
 *
 * Security guarantees:
 * - Every JSON-RPC call sends the caller's own verified `Authorization: Bearer <token>`.
 * - No session, token, or tool result is ever shared across users or cached in module scope.
 * - `place_order` is blocked by default so the LLM can never bypass explicit user checkout approval.
 * - Raw tokens are never included in thrown errors or returned metadata.
 */
export function createMcpBridge(options: McpBridgeOptions) {
  const endpointUrl = options.endpointUrl ?? 'http://127.0.0.1/mcp'
  const fetchFn: McpBridgeFetch = options.fetchFn ?? ((req) => fetch(req))
  const blocked = new Set(options.blockedTools ?? DEFAULT_BLOCKED_TOOLS)
  const timeoutMs = options.timeoutMs ?? 15_000
  let rpcId = 0

  const sendRpc = async (method: string, params?: Record<string, unknown>): Promise<unknown> => {
    const body = JSON.stringify({
      jsonrpc: '2.0',
      id: ++rpcId,
      method,
      ...(params !== undefined ? { params } : {}),
    })
    const req = new Request(endpointUrl, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${options.bearerToken}`,
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
      },
      body,
      signal: AbortSignal.timeout(timeoutMs),
    })

    let response: Response
    try {
      response = await fetchFn(req)
    } catch (error) {
      if (error instanceof DOMException && error.name === 'TimeoutError') {
        throw new AppError(504, 'MCP_TIMEOUT', 'MCP tool call timed out.')
      }
      throw new AppError(502, 'MCP_UNREACHABLE', 'Could not reach internal MCP endpoint.')
    }

    if (response.status === 401) {
      throw new AppError(401, 'UNAUTHENTICATED', 'MCP bearer token was rejected.')
    }
    if (response.status === 403) {
      throw new AppError(403, 'FORBIDDEN', 'MCP request was rejected by origin or access policy.')
    }
    if (!response.ok) {
      throw new AppError(502, 'MCP_HTTP_ERROR', `MCP endpoint returned HTTP ${response.status}.`)
    }

    const rpc = await parseJsonRpcBody(response)
    if (rpc.error) {
      throw new AppError(
        502,
        'MCP_RPC_ERROR',
        rpc.error.message || 'MCP JSON-RPC call failed.',
      )
    }
    return rpc.result
  }

  return {
    async listTools(options?: { includeBlocked?: boolean }): Promise<McpToolDefinition[]> {
      const result = (await sendRpc('tools/list', {})) as { tools?: unknown[] } | undefined
      const rawTools = Array.isArray(result?.tools) ? result.tools : []
      const tools: McpToolDefinition[] = []
      for (const item of rawTools) {
        if (!item || typeof item !== 'object') continue
        const t = item as Record<string, unknown>
        const name = typeof t['name'] === 'string' ? t['name'] : ''
        if (!name) continue
        if (!options?.includeBlocked && blocked.has(name)) continue
        const description = typeof t['description'] === 'string' ? t['description'] : ''
        const inputSchema =
          t['inputSchema'] && typeof t['inputSchema'] === 'object'
            ? (t['inputSchema'] as Record<string, unknown>)
            : { type: 'object', properties: {} }
        tools.push({ name, description, inputSchema })
      }
      return tools
    },

    async callTool(name: string, args: Record<string, unknown> = {}): Promise<McpToolCallResult> {
      if (blocked.has(name)) {
        const payload = {
          error: {
            code: 'APPROVAL_REQUIRED',
            message:
              'Genie cannot call place_order autonomously. Ask the user to review the preview and explicitly approve checkout in the app (including separate high-value acknowledgement above ₹2,000).',
          },
        }
        return {
          ok: false,
          isError: true,
          contentText: JSON.stringify(payload),
          structured: payload,
          errorCode: 'APPROVAL_REQUIRED',
          errorMessage: payload.error.message,
        }
      }

      const result = (await sendRpc('tools/call', { name, arguments: args })) as
        | {
            isError?: boolean
            content?: Array<{ type?: string; text?: string }>
            structuredContent?: unknown
          }
        | undefined

      const isError = result?.isError === true
      const textParts = Array.isArray(result?.content)
        ? result.content
            .filter((p) => p && p.type === 'text' && typeof p.text === 'string')
            .map((p) => p.text!)
        : []
      const contentText = textParts.join('\n') || (result?.structuredContent ? JSON.stringify(result.structuredContent) : '')
      let structured: unknown = result?.structuredContent
      if (structured === undefined && contentText) {
        try {
          structured = JSON.parse(contentText)
        } catch {
          structured = { text: contentText }
        }
      }

      let errorCode: string | undefined
      let errorMessage: string | undefined
      if (isError && structured && typeof structured === 'object') {
        const errObj = (structured as Record<string, unknown>)['error']
        if (errObj && typeof errObj === 'object') {
          const rec = errObj as Record<string, unknown>
          if (typeof rec['code'] === 'string') errorCode = rec['code']
          if (typeof rec['message'] === 'string') errorMessage = rec['message']
        }
      }

      return {
        ok: !isError,
        isError,
        contentText,
        structured: sanitizeToolCallMetadata(structured),
        errorCode,
        errorMessage,
      }
    },
  }
}

export type McpBridge = ReturnType<typeof createMcpBridge>
