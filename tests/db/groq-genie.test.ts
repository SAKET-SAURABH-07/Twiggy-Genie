import assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import { AppError } from '../../src/domain/errors.ts'
import { createGroqClient } from '../../src/domain/groq-client.ts'
import { createMcpBridge } from '../../src/domain/mcp-bridge.ts'
import { loadGroqConfig } from '../../src/server/env.ts'

describe('loadGroqConfig', () => {
  test('uses safe defaults when GROQ_* env vars are unset', () => {
    const cfg = loadGroqConfig({})
    assert.equal(cfg.apiKey, undefined)
    assert.equal(cfg.model, 'openai/gpt-oss-120b')
    assert.equal(cfg.baseUrl, 'https://api.groq.com/openai/v1')
    assert.equal(cfg.timeoutMs, 45_000)
    assert.equal(cfg.maxToolIterations, 8)
  })

  test('rejects invalid base URL and timeout', () => {
    assert.throws(() => loadGroqConfig({ GROQ_BASE_URL: 'not-a-url' }), /Invalid GROQ_BASE_URL/)
    assert.throws(() => loadGroqConfig({ GROQ_TIMEOUT_MS: '100' }), /Invalid GROQ_TIMEOUT_MS/)
    assert.throws(() => loadGroqConfig({ GROQ_MAX_TOOL_ITERATIONS: '99' }), /Invalid GROQ_MAX_TOOL_ITERATIONS/)
  })
})

describe('createGroqClient', () => {
  test('returns 503 LLM_NOT_CONFIGURED when apiKey is missing', async () => {
    const client = createGroqClient({
      config: {
        apiKey: undefined,
        model: 'openai/gpt-oss-120b',
        baseUrl: 'https://api.groq.com/openai/v1',
        timeoutMs: 5_000,
        maxToolIterations: 4,
      },
    })
    assert.equal(client.isConfigured(), false)
    await assert.rejects(
      () => client.createResponse({ instructions: 'hi', input: [{ role: 'user', content: 'hello' }] }),
      (err: unknown) => err instanceof AppError && err.status === 503 && err.code === 'LLM_NOT_CONFIGURED',
    )
  })

  test('parses function calls, message text, and real usage', async () => {
    let seenAuth = ''
    let seenStore: unknown
    const client = createGroqClient({
      config: {
        apiKey: 'gsk_test_secret_value',
        model: 'openai/gpt-oss-120b',
        baseUrl: 'https://api.groq.com/openai/v1',
        timeoutMs: 5_000,
        maxToolIterations: 4,
      },
      fetchFn: async (_url, init) => {
        seenAuth = new Headers(init?.headers).get('authorization') ?? ''
        const body = JSON.parse(String(init?.body))
        seenStore = body.store
        return new Response(
          JSON.stringify({
            id: 'resp_1',
            status: 'completed',
            model: 'openai/gpt-oss-120b',
            output: [
              { type: 'reasoning', summary: [] },
              {
                type: 'function_call',
                call_id: 'call_abc',
                name: 'search_restaurants',
                arguments: '{"city":"Bengaluru","openNow":true}',
              },
            ],
            usage: {
              input_tokens: 120,
              output_tokens: 40,
              output_tokens_details: { reasoning_tokens: 15 },
              total_tokens: 160,
            },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        )
      },
    })

    const res = await client.createResponse({
      instructions: 'Be safe.',
      input: [{ role: 'user', content: 'Find food' }],
      tools: [{ type: 'function', name: 'search_restaurants', description: 'search', parameters: { type: 'object' } }],
    })

    assert.equal(seenAuth, 'Bearer gsk_test_secret_value')
    assert.equal(seenStore, false)
    assert.equal(res.functionCalls.length, 1)
    assert.equal(res.functionCalls[0]!.name, 'search_restaurants')
    assert.deepEqual(res.functionCalls[0]!.argumentsParsed, { city: 'Bengaluru', openNow: true })
    assert.deepEqual(res.usage, { inputTokens: 120, outputTokens: 40, reasoningTokens: 15, totalTokens: 160 })
  })

  test('streams SSE text deltas and preserves final usage', async () => {
    const sse = [
      'event: response.output_text.delta',
      'data: {"type":"response.output_text.delta","delta":"Hello "}',
      '',
      'event: response.output_text.delta',
      'data: {"type":"response.output_text.delta","delta":"world!"}',
      '',
      'event: response.completed',
      'data: {"type":"response.completed","response":{"id":"resp_s","status":"completed","model":"openai/gpt-oss-120b","output":[{"type":"message","content":[{"type":"output_text","text":"Hello world!"}]}],"usage":{"input_tokens":50,"output_tokens":10,"total_tokens":60}}}',
      '',
    ].join('\n')

    const client = createGroqClient({
      config: {
        apiKey: 'gsk_test_secret_value',
        model: 'openai/gpt-oss-120b',
        baseUrl: 'https://api.groq.com/openai/v1',
        timeoutMs: 5_000,
        maxToolIterations: 4,
      },
      fetchFn: async () => new Response(sse, { status: 200, headers: { 'content-type': 'text/event-stream' } }),
    })

    const deltas: string[] = []
    const res = await client.createResponse({
      instructions: 'Be concise.',
      input: [{ role: 'user', content: 'Hi' }],
      onTextDelta: (d) => {
        deltas.push(d)
      },
    })

    assert.deepEqual(deltas, ['Hello ', 'world!'])
    assert.equal(res.text, 'Hello world!')
    assert.equal(res.usage.totalTokens, 60)
  })

  test('retries HTTP 429 and maps persistent rate limit to AppError 429', async () => {
    let attempts = 0
    const client = createGroqClient({
      maxRetries: 1,
      config: {
        apiKey: 'gsk_test_secret_value',
        model: 'openai/gpt-oss-120b',
        baseUrl: 'https://api.groq.com/openai/v1',
        timeoutMs: 5_000,
        maxToolIterations: 4,
      },
      fetchFn: async () => {
        attempts++
        return new Response(
          JSON.stringify({ error: { message: 'Rate limit exceeded' } }),
          { status: 429, headers: { 'retry-after': '0', 'content-type': 'application/json' } },
        )
      },
    })

    await assert.rejects(
      () => client.createResponse({ instructions: 'hi', input: [{ role: 'user', content: 'test' }] }),
      (err: unknown) => err instanceof AppError && err.status === 429 && err.code === 'LLM_RATE_LIMITED',
    )
    assert.equal(attempts, 2)
  })

  test('maps timeout and malformed JSON to typed AppErrors without leaking apiKey', async () => {
    const timeoutClient = createGroqClient({
      maxRetries: 0,
      config: {
        apiKey: 'gsk_super_secret_do_not_leak',
        model: 'openai/gpt-oss-120b',
        baseUrl: 'https://api.groq.com/openai/v1',
        timeoutMs: 5_000,
        maxToolIterations: 4,
      },
      fetchFn: async () => {
        throw new DOMException('timed out', 'TimeoutError')
      },
    })
    await assert.rejects(
      () => timeoutClient.createResponse({ instructions: 'hi', input: [{ role: 'user', content: 'test' }] }),
      (err: unknown) =>
        err instanceof AppError &&
        err.status === 504 &&
        err.code === 'LLM_TIMEOUT' &&
        !err.message.includes('gsk_super_secret'),
    )

    const badJsonClient = createGroqClient({
      maxRetries: 0,
      config: {
        apiKey: 'gsk_super_secret_do_not_leak',
        model: 'openai/gpt-oss-120b',
        baseUrl: 'https://api.groq.com/openai/v1',
        timeoutMs: 5_000,
        maxToolIterations: 4,
      },
      fetchFn: async () => new Response('<<<not json>>>', { status: 200, headers: { 'content-type': 'application/json' } }),
    })
    await assert.rejects(
      () => badJsonClient.createResponse({ instructions: 'hi', input: [{ role: 'user', content: 'test' }] }),
      (err: unknown) => err instanceof AppError && err.status === 502 && err.code === 'GROQ_MALFORMED_RESPONSE',
    )
  })
})

describe('createMcpBridge', () => {
  test('filters out place_order on listTools and blocks autonomous place_order execution', async () => {
    const seenCalls: string[] = []
    const bridge = createMcpBridge({
      bearerToken: 'tg_user_alice',
      fetchFn: async (req) => {
        const body = (await req.json()) as { method: string; id: number }
        seenCalls.push(`${body.method}:${req.headers.get('authorization')}`)
        if (body.method === 'tools/list') {
          return new Response(
            JSON.stringify({
              jsonrpc: '2.0',
              id: body.id,
              result: {
                tools: [
                  { name: 'search_restaurants', description: 'search', inputSchema: { type: 'object' } },
                  { name: 'preview_order', description: 'preview', inputSchema: { type: 'object' } },
                  { name: 'place_order', description: 'place', inputSchema: { type: 'object' } },
                ],
              },
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          )
        }
        throw new Error(`Unexpected RPC method: ${body.method}`)
      },
    })

    const tools = await bridge.listTools()
    assert.deepEqual(
      tools.map((t) => t.name),
      ['search_restaurants', 'preview_order'],
    )
    assert.deepEqual(seenCalls, ['tools/list:Bearer tg_user_alice'])

    const blockedRes = await bridge.callTool('place_order', { confirmationId: 'conf_123' })
    assert.equal(blockedRes.ok, false)
    assert.equal(blockedRes.isError, true)
    assert.equal(blockedRes.errorCode, 'APPROVAL_REQUIRED')
    // Must NEVER reach the MCP HTTP endpoint!
    assert.equal(seenCalls.length, 1)
  })

  test('isolates per-user bearer tokens and redacts secrets in structured tool outputs', async () => {
    const bridgeA = createMcpBridge({
      bearerToken: 'tg_alice_token_111',
      fetchFn: async (req) => {
        assert.equal(req.headers.get('authorization'), 'Bearer tg_alice_token_111')
        return new Response(
          'data: {"jsonrpc":"2.0","id":1,"result":{"content":[{"type":"text","text":"{\\"user_id\\":\\"alice\\",\\"token\\":\\"tg_alice_token_111\\"}"}],"structuredContent":{"user_id":"alice","token":"tg_alice_token_111"}}}\n\n',
          { status: 200, headers: { 'content-type': 'text/event-stream' } },
        )
      },
    })
    const bridgeB = createMcpBridge({
      bearerToken: 'tg_bob_token_222',
      fetchFn: async (req) => {
        assert.equal(req.headers.get('authorization'), 'Bearer tg_bob_token_222')
        return new Response(
          JSON.stringify({
            jsonrpc: '2.0',
            id: 1,
            result: { structuredContent: { user_id: 'bob' } },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        )
      },
    })

    const resA = await bridgeA.callTool('whoami', {})
    const resB = await bridgeB.callTool('whoami', {})
    assert.equal(resA.ok, true)
    assert.equal((resA.structured as Record<string, unknown>)['user_id'], 'alice')
    assert.notEqual((resA.structured as Record<string, unknown>)['token'], 'tg_alice_token_111')
    assert.equal(resB.ok, true)
    assert.equal((resB.structured as Record<string, unknown>)['user_id'], 'bob')
  })
})
