import { createMcpHandler, validateOriginHeader } from '@modelcontextprotocol/server'
import type { Context } from 'hono'
import type { Database } from '../db/client.ts'
import { isValidPrincipal, type Principal, type TokenVerifier } from '../domain/auth.ts'
import { buildServer, type McpServerDeps } from './tools.ts'

const fail = (code: string, message: string) => ({ error: { code, message } })

const toCamelCase = (key: string) => key.replace(/_([a-z0-9])/g, (_match, char: string) => char.toUpperCase())

/**
 * Accepts `restaurant_id` as well as `restaurantId`. The published schemas use camelCase, but the
 * dataset and brief use snake_case, and models mix the two. An explicit camelCase value always wins.
 * Only top-level argument names of `tools/call` are touched; values are never changed.
 */
export function acceptSnakeCaseArguments(body: unknown): unknown {
  if (Array.isArray(body)) return body.map(acceptSnakeCaseArguments)
  if (typeof body !== 'object' || body === null) return body
  const rpc = body as { method?: unknown; params?: { arguments?: unknown } }
  const args = rpc.params?.arguments
  if (rpc.method !== 'tools/call' || typeof args !== 'object' || args === null || Array.isArray(args)) return body
  const source = args as Record<string, unknown>
  const normalized: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(source)) {
    const camel = toCamelCase(key)
    if (camel === key || !(camel in source)) normalized[camel] = value
  }
  return { ...rpc, params: { ...rpc.params, arguments: normalized } }
}

async function normalizedRequest(request: Request): Promise<Request> {
  if (request.method !== 'POST') return request
  const text = await request.text()
  let body = text
  try {
    body = JSON.stringify(acceptSnakeCaseArguments(JSON.parse(text)))
  } catch {
    // Not JSON: pass it through so the SDK returns its own protocol error.
  }
  const headers = new Headers(request.headers)
  headers.delete('content-length')
  return new Request(request.url, { method: 'POST', headers, body, signal: request.signal })
}

export function createMcpRoute(
  verify: TokenVerifier,
  allowedOriginHostnames: string[],
  deps?: McpServerDeps | Database,
) {
  const serverDeps: McpServerDeps | undefined =
    deps && 'select' in deps ? { db: deps } : deps
  const mcp = createMcpHandler((ctx) => buildServer(ctx.authInfo, serverDeps))

  return async (c: Context): Promise<Response> => {
    // Origin first. Fixed body so the caller header value is never echoed.
    if (!validateOriginHeader(c.req.header('origin'), allowedOriginHostnames).ok) {
      return c.json(fail('FORBIDDEN_ORIGIN', 'Origin is not allowed.'), 403)
    }
    // Bearer only. Cookies, query strings and request bodies are never consulted.
    const token = /^Bearer ([A-Za-z0-9._~+/-]+=*)$/i.exec(c.req.header('authorization') ?? '')?.[1]
    let principal: Principal | null = null
    if (token) {
      try {
        const verified = await verify(token)
        principal = isValidPrincipal(verified) ? verified : null
      } catch {
        principal = null
      }
    }
    if (!token || !principal) {
      c.header('WWW-Authenticate', 'Bearer')
      return c.json(fail('UNAUTHENTICATED', 'A valid bearer token is required.'), 401)
    }
    return mcp.fetch(await normalizedRequest(c.req.raw), {
      authInfo: {
        token,
        clientId: 'bearer',
        scopes: [],
        expiresAt: principal.expiresAt,
        extra: { userId: principal.userId },
      },
    })
  }
}
