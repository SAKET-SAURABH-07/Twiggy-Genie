import assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import { AppError } from '../../src/domain/errors.ts'
import { createGroqClient } from '../../src/domain/groq-client.ts'
import { buildSarvamMessages, createSarvamClient } from '../../src/domain/sarvam-client.ts'
import { loadLlmProvider, loadSarvamConfig } from '../../src/server/env.ts'

describe('Sarvam config and provider selection', () => {
  test('loadLlmProvider defaults to groq and accepts sarvam', () => {
    assert.equal(loadLlmProvider({}), 'groq')
    assert.equal(loadLlmProvider({ LLM_PROVIDER: 'sarvam' }), 'sarvam')
    assert.equal(loadLlmProvider({ LLM_PROVIDER: 'GROQ' }), 'groq')
    assert.throws(() => loadLlmProvider({ LLM_PROVIDER: 'unknown' }), /Invalid LLM_PROVIDER/)
  })

  test('loadSarvamConfig uses documented v2 defaults and validates fields', () => {
    const cfg = loadSarvamConfig({})
    assert.equal(cfg.apiKey, undefined)
    assert.equal(cfg.model, 'sarvam-105b')
    assert.equal(cfg.baseUrl, 'https://api.sarvam.ai/v2')
    assert.equal(cfg.timeoutMs, 45_000)
    assert.equal(cfg.maxToolIterations, 8)

    assert.throws(() => loadSarvamConfig({ SARVAM_BASE_URL: 'invalid' }), /Invalid SARVAM_BASE_URL/)
    assert.throws(() => loadSarvamConfig({ SARVAM_TIMEOUT_MS: '50' }), /Invalid SARVAM_TIMEOUT_MS/)
    assert.throws(() => loadSarvamConfig({ SARVAM_MAX_TOOL_ITERATIONS: '99' }), /Invalid SARVAM_MAX_TOOL_ITERATIONS/)
  })
})

describe('Cross-provider API key mismatch guards', () => {
  test('Sarvam refuses to send a Groq key (gsk_...)', async () => {
    let called = false
    const client = createSarvamClient({
      config: {
        apiKey: 'gsk_should_never_go_to_sarvam',
        model: 'sarvam-105b',
        baseUrl: 'https://api.sarvam.ai/v2',
        timeoutMs: 5_000,
        maxToolIterations: 4,
      },
      fetchFn: async () => {
        called = true
        throw new Error('must not be called')
      },
    })
    assert.equal(client.isConfigured(), false)
    await assert.rejects(
      () => client.createResponse({ instructions: 'hi', input: [{ role: 'user', content: 'hello' }] }),
      (err: unknown) =>
        err instanceof AppError &&
        err.status === 503 &&
        err.code === 'LLM_PROVIDER_KEY_MISMATCH' &&
        !err.message.includes('gsk_should_never'),
    )
    assert.equal(called, false)
  })

  test('Groq refuses to send a Sarvam key (sk_...)', async () => {
    let called = false
    const client = createGroqClient({
      config: {
        apiKey: 'sk_should_never_go_to_groq',
        model: 'openai/gpt-oss-120b',
        baseUrl: 'https://api.groq.com/openai/v1',
        timeoutMs: 5_000,
        maxToolIterations: 4,
      },
      fetchFn: async () => {
        called = true
        throw new Error('must not be called')
      },
    })
    assert.equal(client.isConfigured(), false)
    await assert.rejects(
      () => client.createResponse({ instructions: 'hi', input: [{ role: 'user', content: 'hello' }] }),
      (err: unknown) =>
        err instanceof AppError &&
        err.status === 503 &&
        err.code === 'LLM_PROVIDER_KEY_MISMATCH' &&
        !err.message.includes('sk_should_never'),
    )
    assert.equal(called, false)
  })
})

describe('createSarvamClient', () => {
  test('groups consecutive function calls into assistant tool_calls and maps outputs to role tool', () => {
    const messages = buildSarvamMessages('Be safe.', [
      { role: 'user', content: 'Find food' },
      { type: 'function_call', call_id: 'c1', name: 'search_restaurants', arguments: '{"city":"Bengaluru"}' },
      { type: 'function_call', call_id: 'c2', name: 'view_cart', arguments: '{}' },
      { type: 'function_call_output', call_id: 'c1', output: '{"restaurants":[]}' },
      { type: 'function_call_output', call_id: 'c2', output: '{"items":[]}' },
    ])
    assert.equal(messages.length, 5)
    assert.equal(messages[0]?.role, 'system')
    assert.equal(messages[1]?.role, 'user')
    assert.equal(messages[2]?.role, 'assistant')
    assert.equal((messages[2] as { tool_calls?: unknown[] }).tool_calls?.length, 2)
    assert.equal(messages[3]?.role, 'tool')
    assert.equal(messages[4]?.role, 'tool')
  })

  test('calls documented /v2/chat/completions with api-subscription-key and parses tool calls + usage', async () => {
    let seenUrl = ''
    let seenHeader = ''
    let seenBody: Record<string, unknown> = {}

    const client = createSarvamClient({
      config: {
        apiKey: 'sk_test_sarvam_key',
        model: 'sarvam-105b',
        baseUrl: 'https://api.sarvam.ai/v2',
        timeoutMs: 5_000,
        maxToolIterations: 4,
      },
      fetchFn: async (url, init) => {
        seenUrl = String(url)
        seenHeader = new Headers(init?.headers).get('api-subscription-key') ?? ''
        seenBody = JSON.parse(String(init?.body))
        return new Response(
          JSON.stringify({
            id: 'chatcmpl_1',
            model: 'sarvam-105b',
            choices: [
              {
                index: 0,
                finish_reason: 'tool_calls',
                message: {
                  role: 'assistant',
                  content: null,
                  tool_calls: [
                    {
                      id: 'tc_1',
                      type: 'function',
                      function: { name: 'search_restaurants', arguments: '{"city":"Delhi","openNow":true}' },
                    },
                  ],
                },
              },
            ],
            usage: { prompt_tokens: 110, completion_tokens: 35, total_tokens: 145 },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        )
      },
    })

    const res = await client.createResponse({
      instructions: 'System rules',
      input: [{ role: 'user', content: 'Order food' }],
      tools: [{ type: 'function', name: 'search_restaurants', description: 'search', parameters: { type: 'object' } }],
    })

    assert.equal(seenUrl, 'https://api.sarvam.ai/v2/chat/completions')
    assert.equal(seenHeader, 'sk_test_sarvam_key')
    assert.equal(seenBody['model'], 'sarvam-105b')
    assert.equal(Array.isArray(seenBody['tools']), true)
    assert.equal(res.functionCalls.length, 1)
    assert.equal(res.functionCalls[0]?.name, 'search_restaurants')
    assert.deepEqual(res.functionCalls[0]?.argumentsParsed, { city: 'Delhi', openNow: true })
    assert.deepEqual(res.usage, { inputTokens: 110, outputTokens: 35, reasoningTokens: 0, totalTokens: 145 })
  })

  test('streams SSE text deltas, assembles chunked tool_calls, and parses final usage', async () => {
    const sse = [
      'data: {"id":"cmpl_s","model":"sarvam-105b","choices":[{"delta":{"content":"Namaste "}}]}',
      '',
      'data: {"id":"cmpl_s","model":"sarvam-105b","choices":[{"delta":{"content":"ji!"}}]}',
      '',
      'data: {"id":"cmpl_s","model":"sarvam-105b","choices":[{"delta":{"tool_calls":[{"index":0,"id":"tc_s1","function":{"name":"view_","arguments":"{\\"a\\":"}}]}}]}',
      '',
      'data: {"id":"cmpl_s","model":"sarvam-105b","choices":[{"delta":{"tool_calls":[{"index":0,"function":{"name":"cart","arguments":"1}"}}]},"finish_reason":"tool_calls"}]}',
      '',
      'data: {"id":"cmpl_s","model":"sarvam-105b","choices":[],"usage":{"prompt_tokens":40,"completion_tokens":12,"total_tokens":52}}',
      '',
      'data: [DONE]',
      '',
    ].join('\n')

    const client = createSarvamClient({
      config: {
        apiKey: 'sk_test_sarvam_key',
        model: 'sarvam-105b',
        baseUrl: 'https://api.sarvam.ai/v2',
        timeoutMs: 5_000,
        maxToolIterations: 4,
      },
      fetchFn: async () => new Response(sse, { status: 200, headers: { 'content-type': 'text/event-stream' } }),
    })

    const deltas: string[] = []
    const res = await client.createResponse({
      instructions: 'Be helpful.',
      input: [{ role: 'user', content: 'Hi' }],
      onTextDelta: (d) => {
        deltas.push(d)
      },
    })

    assert.deepEqual(deltas, ['Namaste ', 'ji!'])
    assert.equal(res.text, 'Namaste ji!')
    assert.equal(res.functionCalls.length, 1)
    assert.equal(res.functionCalls[0]?.name, 'view_cart')
    assert.deepEqual(res.functionCalls[0]?.argumentsParsed, { a: 1 })
    assert.deepEqual(res.usage, { inputTokens: 40, outputTokens: 12, reasoningTokens: 0, totalTokens: 52 })
  })

  test('retries HTTP 429 and maps timeout/malformed JSON cleanly without leaking apiKey', async () => {
    let attempts = 0
    const rateClient = createSarvamClient({
      maxRetries: 1,
      config: {
        apiKey: 'sk_secret_never_leak',
        model: 'sarvam-105b',
        baseUrl: 'https://api.sarvam.ai/v2',
        timeoutMs: 5_000,
        maxToolIterations: 4,
      },
      fetchFn: async () => {
        attempts++
        return new Response(
          JSON.stringify({ error: { message: 'Rate limited' } }),
          { status: 429, headers: { 'retry-after': '0', 'content-type': 'application/json' } },
        )
      },
    })
    await assert.rejects(
      () => rateClient.createResponse({ instructions: 'hi', input: [{ role: 'user', content: 'x' }] }),
      (err: unknown) =>
        err instanceof AppError && err.status === 429 && err.code === 'LLM_RATE_LIMITED' && !err.message.includes('sk_secret'),
    )
    assert.equal(attempts, 2)

    const timeoutClient = createSarvamClient({
      maxRetries: 0,
      config: {
        apiKey: 'sk_secret_never_leak',
        model: 'sarvam-105b',
        baseUrl: 'https://api.sarvam.ai/v2',
        timeoutMs: 5_000,
        maxToolIterations: 4,
      },
      fetchFn: async () => {
        throw new DOMException('timed out', 'TimeoutError')
      },
    })
    await assert.rejects(
      () => timeoutClient.createResponse({ instructions: 'hi', input: [{ role: 'user', content: 'x' }] }),
      (err: unknown) => err instanceof AppError && err.status === 504 && err.code === 'LLM_TIMEOUT',
    )

    const badJsonClient = createSarvamClient({
      maxRetries: 0,
      config: {
        apiKey: 'sk_secret_never_leak',
        model: 'sarvam-105b',
        baseUrl: 'https://api.sarvam.ai/v2',
        timeoutMs: 5_000,
        maxToolIterations: 4,
      },
      fetchFn: async () => new Response('not-json', { status: 200, headers: { 'content-type': 'application/json' } }),
    })
    await assert.rejects(
      () => badJsonClient.createResponse({ instructions: 'hi', input: [{ role: 'user', content: 'x' }] }),
      (err: unknown) => err instanceof AppError && err.status === 502 && err.code === 'SARVAM_MALFORMED_RESPONSE',
    )
  })

  test('enforces max_tokens >= 2048 and ignores reasoning_content for user-visible output', async () => {
    let seenBody: Record<string, unknown> = {}
    const client = createSarvamClient({
      config: {
        apiKey: 'sk_test_sarvam_key',
        model: 'sarvam-105b',
        baseUrl: 'https://api.sarvam.ai/v2',
        timeoutMs: 5_000,
        maxToolIterations: 4,
      },
      fetchFn: async (_url, init) => {
        seenBody = JSON.parse(String(init?.body))
        return new Response(
          JSON.stringify({
            id: 'chatcmpl_r',
            model: 'sarvam-105b',
            choices: [
              {
                index: 0,
                finish_reason: 'stop',
                message: {
                  role: 'assistant',
                  content: 'Visible reply only.',
                  reasoning_content: 'SECRET CHAIN OF THOUGHT',
                },
              },
            ],
            usage: {
              prompt_tokens: 20,
              completion_tokens: 90,
              total_tokens: 110,
              completion_tokens_details: { reasoning_tokens: 75 },
            },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        )
      },
    })

    const res = await client.createResponse({
      instructions: 'Be safe.',
      input: [{ role: 'user', content: 'Hi' }],
      maxOutputTokens: 128,
    })
    assert.equal(seenBody['max_tokens'], 2048)
    assert.equal(res.text, 'Visible reply only.')
    assert.ok(!res.text.includes('SECRET CHAIN OF THOUGHT'))
    assert.deepEqual(res.usage, { inputTokens: 20, outputTokens: 90, reasoningTokens: 75, totalTokens: 110 })
  })

  test('streams only content deltas (never reasoning_content) and flushes a final line without newline', async () => {
    // Last line intentionally has no trailing newline and carries the final usage/tool call.
    const sse = [
      'data: {"id":"cmpl_r","model":"sarvam-105b","choices":[{"delta":{"reasoning_content":"HIDDEN THOUGHTS"}}]}',
      'data: {"id":"cmpl_r","model":"sarvam-105b","choices":[{"delta":{"content":"Hello "}}]}',
      'data: {"id":"cmpl_r","model":"sarvam-105b","choices":[{"delta":{"content":"there"},"finish_reason":"stop"}]}',
      'data: {"id":"cmpl_r","model":"sarvam-105b","choices":[],"usage":{"prompt_tokens":12,"completion_tokens":30,"total_tokens":42,"completion_tokens_details":{"reasoning_tokens":11}}}',
    ].join('\n')

    const client = createSarvamClient({
      config: {
        apiKey: 'sk_test_sarvam_key',
        model: 'sarvam-105b',
        baseUrl: 'https://api.sarvam.ai/v2',
        timeoutMs: 5_000,
        maxToolIterations: 4,
      },
      fetchFn: async () => new Response(sse, { status: 200, headers: { 'content-type': 'text/event-stream' } }),
    })

    const deltas: string[] = []
    const res = await client.createResponse({
      instructions: 'Be helpful.',
      input: [{ role: 'user', content: 'Hi' }],
      onTextDelta: (d) => {
        deltas.push(d)
      },
    })

    assert.deepEqual(deltas, ['Hello ', 'there'])
    assert.equal(res.text, 'Hello there')
    assert.ok(!res.text.includes('HIDDEN'))
    assert.equal(res.status, 'stop')
    assert.equal(res.usage.reasoningTokens, 11)
    assert.equal(res.usage.totalTokens, 42)
  })

  test('maps 403 invalid_api_key_error without echoing the key and retries 5xx once', async () => {
    const authFailClient = createSarvamClient({
      maxRetries: 0,
      config: {
        apiKey: 'sk_super_secret_never_echo',
        model: 'sarvam-105b',
        baseUrl: 'https://api.sarvam.ai/v2',
        timeoutMs: 5_000,
        maxToolIterations: 4,
      },
      fetchFn: async () =>
        new Response(JSON.stringify({ error: { message: 'Invalid API key', code: 'invalid_api_key_error' } }), {
          status: 403,
          headers: { 'content-type': 'application/json' },
        }),
    })
    await assert.rejects(
      () => authFailClient.createResponse({ instructions: 'hi', input: [{ role: 'user', content: 'x' }] }),
      (err: unknown) =>
        err instanceof AppError &&
        err.status === 502 &&
        err.code === 'LLM_REQUEST_FAILED' &&
        !err.message.includes('sk_super_secret_never_echo'),
    )

    let attempts = 0
    const flakyClient = createSarvamClient({
      maxRetries: 1,
      config: {
        apiKey: 'sk_test_sarvam_key',
        model: 'sarvam-105b',
        baseUrl: 'https://api.sarvam.ai/v2',
        timeoutMs: 5_000,
        maxToolIterations: 4,
      },
      fetchFn: async () => {
        attempts++
        if (attempts === 1) return new Response(JSON.stringify({ error: { message: 'Overloaded' } }), { status: 503 })
        return new Response(
          JSON.stringify({
            id: 'chatcmpl_retry',
            model: 'sarvam-105b',
            choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content: 'Recovered' } }],
            usage: { prompt_tokens: 5, completion_tokens: 2, total_tokens: 7 },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        )
      },
    })
    const res = await flakyClient.createResponse({ instructions: 'hi', input: [{ role: 'user', content: 'x' }] })
    assert.equal(attempts, 2)
    assert.equal(res.text, 'Recovered')
  })

  test('maps SSE and JSON error payloads to typed errors and redacts the configured API key', async () => {
    const sse = [
      'data: {"error":{"message":"upstream failure for key sk_secret_stream_key","type":"server_error"}}',
      'data: [DONE]',
    ].join('\n')
    const streamClient = createSarvamClient({
      maxRetries: 0,
      config: {
        apiKey: 'sk_secret_stream_key',
        model: 'sarvam-105b',
        baseUrl: 'https://api.sarvam.ai/v2',
        timeoutMs: 5_000,
        maxToolIterations: 4,
      },
      fetchFn: async () => new Response(sse, { status: 200, headers: { 'content-type': 'text/event-stream' } }),
    })
    await assert.rejects(
      () =>
        streamClient.createResponse({
          instructions: 'hi',
          input: [{ role: 'user', content: 'x' }],
          onTextDelta: () => {},
        }),
      (err: unknown) =>
        err instanceof AppError &&
        err.status === 502 &&
        err.code === 'LLM_PROVIDER_ERROR' &&
        err.message.includes('[REDACTED]') &&
        !err.message.includes('sk_secret_stream_key'),
    )

    const jsonClient = createSarvamClient({
      maxRetries: 0,
      config: {
        apiKey: 'sk_secret_json_key',
        model: 'sarvam-105b',
        baseUrl: 'https://api.sarvam.ai/v2',
        timeoutMs: 5_000,
        maxToolIterations: 4,
      },
      fetchFn: async () =>
        new Response(JSON.stringify({ error: { message: 'error while validating sk_secret_json_key' } }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }),
    })
    await assert.rejects(
      () => jsonClient.createResponse({ instructions: 'hi', input: [{ role: 'user', content: 'x' }] }),
      (err: unknown) =>
        err instanceof AppError &&
        err.status === 502 &&
        err.code === 'LLM_PROVIDER_ERROR' &&
        err.message.includes('[REDACTED]') &&
        !err.message.includes('sk_secret_json_key'),
    )
  })

  test('surfaces finish_reason length with reasoning-only usage and no visible content', async () => {
    const client = createSarvamClient({
      maxRetries: 0,
      config: {
        apiKey: 'sk_test_sarvam_key',
        model: 'sarvam-105b',
        baseUrl: 'https://api.sarvam.ai/v2',
        timeoutMs: 5_000,
        maxToolIterations: 4,
      },
      fetchFn: async () =>
        new Response(
          JSON.stringify({
            id: 'chatcmpl_len',
            model: 'sarvam-105b',
            choices: [
              { index: 0, finish_reason: 'length', message: { role: 'assistant', content: null, reasoning_content: 'still thinking' } },
            ],
            usage: {
              prompt_tokens: 10,
              completion_tokens: 2048,
              total_tokens: 2058,
              completion_tokens_details: { reasoning_tokens: 2048 },
            },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        ),
    })
    const res = await client.createResponse({ instructions: 'hi', input: [{ role: 'user', content: 'x' }] })
    assert.equal(res.status, 'length')
    assert.equal(res.text, '')
    assert.equal(res.usage.reasoningTokens, 2048)
  })
})
