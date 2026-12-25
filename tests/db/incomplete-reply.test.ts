/** How the Sarvam client reports a reply that stopped early. */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createSarvamClient } from '../../src/domain/sarvam-client.ts'

const event = (delta: unknown, finish: string | null = null) => `data: ${JSON.stringify({ id: 'x', choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`
const statusOf = async (stream: string) => {
  const client = createSarvamClient({
    maxRetries: 0,
    config: { apiKey: 'sk_test', model: 'sarvam-105b', baseUrl: 'https://api.sarvam.ai/v2', timeoutMs: 5_000, maxToolIterations: 4 },
    fetchFn: async () => new Response(stream, { status: 200, headers: { 'content-type': 'text/event-stream' } }),
  })
  const result = await client.createResponse({ instructions: 'x', input: [{ role: 'user', content: 'x' }], onTextDelta: () => {} })
  assert.equal(result.text, 'Two dosas')
  return result.status
}

test('a finished stream and one cut at the token limit are told apart', async () => {
  assert.equal(await statusOf(`${event({ content: 'Two dosas' })}${event({}, 'stop')}data: [DONE]\n\n`), 'stop')
  assert.equal(await statusOf(`${event({ content: 'Two dosas' })}${event({}, 'length')}data: [DONE]\n\n`), 'length')
})

test('a stream that ends without a finish reason is never reported as completed', async () => {
  assert.equal(await statusOf(event({ content: 'Two dosas' })), 'interrupted')
})
