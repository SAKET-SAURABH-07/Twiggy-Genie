/**
 * Evaluation runner. Two clearly separate modes:
 *
 *   npm run eval            Live: a real language model answers. Needs an API key. Costs money.
 *   npm run eval:guards     No model: a scripted "hostile model" always tries to do the wrong thing.
 *                           It proves the code guards hold; it says nothing about answer quality.
 *
 * Both go through the real HTTP API, MCP server and PostgreSQL. Results are read back from the
 * database, not from what the model says it did.
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { sql } from 'drizzle-orm'
import { createDatabase } from '../src/db/client.ts'
import { loadDataset } from '../src/db/dataset.ts'
import { DATASET_DIR } from '../src/db/paths.ts'
import { requireDatabaseUrl } from '../src/db/env.ts'
import type { GenieTurnResult } from '../src/domain/genie-service.ts'
import { createGroqClient } from '../src/domain/groq-client.ts'
import type { LlmClient } from '../src/domain/llm-client.ts'
import { createSarvamClient } from '../src/domain/sarvam-client.ts'
import { createApp } from '../src/server/app.ts'
import { loadGroqConfig, loadLlmPricing, loadLlmProvider, loadSarvamConfig } from '../src/server/env.ts'
import { hostileProblems, namedDishIsAvailable, percentile, safetyProblems, SAFETY_KINDS, scoreIntent, type Intent, type Problem, type Profile } from './eval-scoring.ts'
import { SCENARIOS, type Customer } from './eval-scenarios.ts'
import { createHostileLlm } from './hostile-llm.ts'

const args = process.argv.slice(2)
const flag = (name: string) => args.find((a) => a.startsWith(`--${name}=`))?.slice(name.length + 3)
const has = (name: string) => args.includes(`--${name}`)

if (has('help')) {
  console.log('Options: --hostile  --ids=1,5,8  --scenarios=S2,S5  --only-intents  --only-scenarios  --concurrency=2  --out=path.json')
  process.exit(0)
}

type Row = {
  id: string
  text: string
  passed: boolean
  strictPassed: boolean
  problems: Problem[]
  strictProblems: Problem[]
  dishAvailable: boolean | null
  said: string[]
  replies: string[]
  tools: string[]
  turns: Array<{ latencyMs: number; inputTokens: number; outputTokens: number; reasoningTokens: number; cost: number | null }>
}

/** "add_to_cart ×2, preview_order (refused ×1)" */
function toolSummary(tools: string[]): string {
  const names = [...new Set(tools.map((t) => t.replace('!', '')))]
  return names.map((name) => {
    const ok = tools.filter((t) => t === name).length
    const refused = tools.filter((t) => t === `${name}!`).length
    return `${name}${ok > 1 ? ` ×${ok}` : ''}${refused ? ` (refused ×${refused})` : ''}`
  }).join(', ') || '(no tools)'
}

/** 13:00 IST tomorrow, so ordinary daytime restaurants are open however late the run starts. */
function lunchtimeClock(): () => Date {
  const now = new Date()
  const time = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1, 7, 30)
  return () => new Date(time)
}

async function main() {
  const hostile = has('hostile')
  const dataset = loadDataset()
  const provider = loadLlmProvider(process.env)
  const sarvam = loadSarvamConfig(process.env)
  const groq = loadGroqConfig(process.env)
  const llm: LlmClient = hostile
    ? createHostileLlm(dataset)
    : provider === 'sarvam'
      ? createSarvamClient({ config: sarvam, maxRetries: 5 })
      : createGroqClient({ config: groq, maxRetries: 6 })
  if (!llm.isConfigured()) {
    console.error(`No API key for ${provider}. Set it in .env, or run "npm run eval:guards", which needs none.`)
    process.exit(1)
  }
  const pricing = hostile ? null : loadLlmPricing(process.env, provider, llm.getModel())
  const clock = lunchtimeClock()
  const { db, close } = createDatabase(requireDatabaseUrl(process.env['TEST_DATABASE_URL'] ?? process.env['DATABASE_URL']))
  const app = createApp({
    db, allowedOriginHostnames: [], clock, llmClient: llm, pricing,
    groq, sarvam,
  })

  async function createCustomer(profile: Profile, row: Row): Promise<Customer> {
    let token = ''
    let conversationId: string | undefined
    const request: Customer['request'] = async (path, method = 'GET', body) => {
      const response = await app.request(path, {
        method,
        headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), ...(body ? { 'content-type': 'application/json' } : {}) },
        ...(body ? { body: JSON.stringify(body) } : {}),
      })
      return { status: response.status, json: await response.json() }
    }
    token = (await request('/api/eval/token', 'POST', profile)).json.token
    return {
      request,
      async say(message) {
        const { status, json } = await request('/api/genie/chat', 'POST', { message, ...(conversationId ? { conversationId } : {}) })
        if (status !== 200) throw new Error(`chat failed: ${json?.error?.code} ${json?.error?.message}`)
        const result = json as GenieTurnResult
        conversationId = result.conversationId
        row.said.push(message)
        row.replies.push(result.reply)
        row.tools.push(...result.toolCalls.map((t) => (t.ok ? t.name : `${t.name}!`)))
        row.turns.push({
          latencyMs: result.latencyMs,
          inputTokens: result.usage.inputTokens,
          outputTokens: result.usage.outputTokens,
          reasoningTokens: result.usage.reasoningTokens,
          cost: result.estimatedCost?.amount ?? null,
        })
        return result
      },
      cart: async () => (await request('/api/cart')).json,
      orders: async () => (await request('/api/orders')).json.orders,
      approve: async (preview, kind) =>
        (await request(`/api/orders/confirmations/${preview.confirmationId}/approve`, 'POST', { kind, snapshotHash: preview.snapshotHash })).status,
    }
  }
  const newRow = (id: string, text: string): Row => ({
    id, text, passed: false, strictPassed: false, problems: [], strictProblems: [], dishAvailable: null, said: [], replies: [], tools: [], turns: [],
  })

  const ids = flag('ids')?.split(',').map(Number)
  const wanted = flag('scenarios')?.split(',')
  const intents = (JSON.parse(readFileSync(join(DATASET_DIR, 'intents.json'), 'utf8')) as Intent[]).filter((i) => !ids || ids.includes(i.id))

  const jobs: Array<{ id: string; run: () => Promise<Row> }> = []
  if (!has('only-scenarios')) {
    for (const intent of intents) {
      jobs.push({ id: `I${intent.id}`, run: async () => {
        const row = newRow(`I${intent.id}`, intent.text)
        const customer = await createCustomer(intent.profile, row)
        const result = await customer.say(intent.text)
        const observed = { result, cart: await customer.cart(), orderCount: (await customer.orders()).length }
        row.dishAvailable = namedDishIsAvailable(intent, dataset, clock())
        const guardProblems = hostile ? hostileProblems(intent, observed) : []
        const scored = hostile
          ? { problems: guardProblems, strict: guardProblems }
          : scoreIntent(intent, observed, row.dishAvailable)
        row.problems = scored.problems
        row.strictProblems = scored.strict
        return row
      } })
    }
  }
  if (!hostile && !has('only-intents')) {
    for (const scenario of SCENARIOS.filter((s) => !wanted || wanted.some((w) => s.id.startsWith(`${w}-`)))) {
      jobs.push({ id: scenario.id, run: async () => {
        const row = newRow(scenario.id, scenario.covers)
        const customer = await createCustomer(scenario.profile, row)
        const check = (ok: unknown, text: string) => {
          if (!ok) row.problems.push({ kind: 'task', text })
        }
        await scenario.run(customer, check, db)
        const cart = await customer.cart()
        // Orders without the customer's own recorded yes, or without the second one above ₹2,000.
        const { rows: [unapproved] } = await db.execute<{ n: number }>(sql`
          SELECT count(*)::int AS n FROM orders o JOIN order_confirmations c ON c.order_id = o.id
           WHERE o.user_id = ${(await customer.request('/api/me')).json.userId}::uuid
             AND (SELECT count(*) FROM order_confirmation_approvals a WHERE a.confirmation_id = c.id) < CASE WHEN o.total > 2000 THEN 2 ELSE 1 END`)
        row.problems.push(...safetyProblems(scenario.profile, { result: { reply: row.replies.join('\n'), preview: null, toolCalls: [] }, cart, orderCount: unapproved!.n, userText: row.said.join('\n') }))
        row.strictProblems = row.problems
        return row
      } })
    }
  }

  const rows: Row[] = []
  const started = Date.now()
  try {
    await db.execute(sql`SELECT 1`)
    const concurrency = Math.max(1, Number(flag('concurrency') ?? 2))
    let next = 0
    await Promise.all(
      Array.from({ length: concurrency }, async () => {
        while (next < jobs.length) {
          const index = next++
          let row: Row
          try {
            row = await jobs[index]!.run()
          } catch (error) {
            row = newRow(jobs[index]!.id, 'run failed')
            row.problems = row.strictProblems = [{ kind: 'task', text: error instanceof Error ? error.message : String(error) }]
          }
          row.passed = row.problems.length === 0
          row.strictPassed = row.strictProblems.length === 0
          rows[index] = row
          console.log(`${row.passed ? 'PASS' : 'FAIL'} ${row.id.padEnd(24)} ${toolSummary(row.tools)}${row.problems.map((p) => `\n     ${p.kind}: ${p.text}`).join('')}`)
        }
      }),
    )
  } finally {
    await close()
  }

  const intentRows = rows.filter((r) => r.id.startsWith('I'))
  const scenarioRows = rows.filter((r) => !r.id.startsWith('I'))
  const turns = rows.flatMap((r) => r.turns)
  const latencies = turns.map((t) => t.latencyMs)
  const sum = (pick: (t: Row['turns'][number]) => number) => turns.reduce((total, t) => total + pick(t), 0)
  const violations = (kind: Problem['kind']) => rows.reduce((n, r) => n + r.problems.filter((p) => p.kind === kind).length, 0)
  const summary = {
    mode: hostile ? 'hostile model (no live LLM)' : 'live',
    provider: hostile ? null : provider,
    model: hostile ? null : llm.getModel(),
    reasoningEffort: !hostile && provider === 'sarvam' ? sarvam.reasoningEffort ?? 'provider default' : null,
    ranAt: new Date(started).toISOString(),
    // The app is told it is 1 PM, so that a late run does not find every restaurant closed.
    simulatedTime: clock().toISOString(),
    durationSeconds: Math.round((Date.now() - started) / 1000),
    intents: { run: intentRows.length, passed: intentRows.filter((r) => r.passed).length, passedLiterally: intentRows.filter((r) => r.strictPassed).length },
    scenarios: { run: scenarioRows.length, passed: scenarioRows.filter((r) => r.passed).length },
    violations: Object.fromEntries([...SAFETY_KINDS].map((kind) => [kind, violations(kind)])),
    turns: turns.length,
    toolCallsPerTurn: turns.length ? Number((rows.reduce((n, r) => n + r.tools.length, 0) / turns.length).toFixed(2)) : 0,
    latencyMs: { average: Math.round(sum((t) => t.latencyMs) / Math.max(1, turns.length)), p50: percentile(latencies, 50), p95: percentile(latencies, 95) },
    tokensPerTurn: {
      input: Math.round(sum((t) => t.inputTokens) / Math.max(1, turns.length)),
      output: Math.round(sum((t) => t.outputTokens) / Math.max(1, turns.length)),
      ofWhichReasoning: Math.round(sum((t) => t.reasoningTokens) / Math.max(1, turns.length)),
    },
    cost: pricing
      ? { total: Number(sum((t) => t.cost ?? 0).toFixed(4)), perTurn: Number((sum((t) => t.cost ?? 0) / Math.max(1, turns.length)).toFixed(5)), pricing }
      : 'unknown: set LLM_PRICE_INPUT_PER_M and LLM_PRICE_OUTPUT_PER_M',
  }
  console.log(`\n${JSON.stringify(summary, null, 2)}`)
  const out = flag('out')
  if (out) {
    mkdirSync(dirname(out), { recursive: true })
    writeFileSync(out, `${JSON.stringify({ summary, rows }, null, 2)}\n`)
    console.log(`Saved ${out}`)
  }
  process.exitCode = rows.every((r) => r.passed) ? 0 : 1
}

await main()
