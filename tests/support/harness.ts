import { after, before } from 'node:test'
import type { AddressInfo } from 'node:net'
import { serve, type ServerType } from '@hono/node-server'
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client'
import { sql } from 'drizzle-orm'
import { migrate } from 'drizzle-orm/node-postgres/migrator'
import { createDatabase, type Database } from '../../src/db/client.ts'
import { loadDataset } from '../../src/db/dataset.ts'
import { requireDatabaseUrl } from '../../src/db/env.ts'
import { MIGRATIONS_DIR } from '../../src/db/paths.ts'
import { seedCatalogue } from '../../src/db/seed.ts'
import { createApp, type AppOptions } from '../../src/server/app.ts'
import { createScriptedLlm, type ScriptContext } from './scripted-llm.ts'

type Script = Parameters<typeof createScriptedLlm>[0]

/** A clean database, a real HTTP server and small helpers, set up and torn down around one test file. */
export function createHarness(options: (db: Database) => Partial<AppOptions> = () => ({})) {
  const url = requireDatabaseUrl(process.env['TEST_DATABASE_URL'], 'TEST_DATABASE_URL')
  if (!/(?:^|[_-])test(?:$|[_-])/i.test(new URL(url).pathname.slice(1))) throw new Error('Refusing to reset a non-test database')
  const servers: ServerType[] = []
  let connection: ReturnType<typeof createDatabase>
  let script: Script = () => ({ text: 'ok' })
  const llm = createScriptedLlm((context: ScriptContext) => script(context))
  const h = {
    db: undefined as unknown as Database,
    base: '',
    llm,
    script(next: Script) { script = next },
    async listen(overrides: Partial<AppOptions> = {}): Promise<string> {
      const app: ReturnType<typeof createApp> = createApp({ db: h.db, allowedOriginHostnames: [], accountLimits: { evalPerIp: 10_000, evalOverall: 10_000 }, llmClient: llm.client, ...options(h.db), ...overrides })
      return await new Promise((resolve) => {
        const server = serve({ fetch: app.fetch, port: 0, hostname: '127.0.0.1' }, () => resolve(`http://127.0.0.1:${(server.address() as AddressInfo).port}`))
        servers.push(server)
      })
    },
    async api(path: string, token?: string, method = 'GET', body?: unknown, headers: Record<string, string> = {}): Promise<{ status: number; headers: Headers; json: any }> {
      const response = await fetch(h.base + path, {
        method,
        headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), ...(body ? { 'content-type': 'application/json' } : {}), ...headers },
        ...(body ? { body: JSON.stringify(body) } : {}),
      })
      return { status: response.status, headers: response.headers, json: (await response.json().catch(() => null)) as any }
    },
    async newUser(profile: Record<string, unknown> = {}): Promise<string> {
      return (await h.api('/api/eval/token', undefined, 'POST', { diet: 'veg', allergens: [], city: 'Bengaluru', ...profile })).json.token
    },
    async chat(token: string, message: string, conversationId?: string): Promise<any> {
      return (await h.api('/api/genie/chat', token, 'POST', { message, ...(conversationId ? { conversationId } : {}) })).json
    },
    async mcp(token: string, base?: string): Promise<{ client: Client; call(name: string, args?: Record<string, unknown>): Promise<{ isError: boolean; data: any }> }> {
      const client = new Client({ name: 'test', version: '1' })
      await client.connect(new StreamableHTTPClientTransport(new URL(`${base ?? h.base}/mcp`), { requestInit: { headers: { Authorization: `Bearer ${token}` } } }))
      return {
        client,
        async call(name: string, args: Record<string, unknown> = {}) {
          const result = await client.callTool({ name, arguments: args })
          return { isError: result.isError === true, data: result.structuredContent as any }
        },
      }
    },
  }
  before(async () => {
    connection = createDatabase(url, { max: 20 })
    h.db = connection.db
    await h.db.execute(sql`DROP SCHEMA IF EXISTS public CASCADE`)
    await h.db.execute(sql`DROP SCHEMA IF EXISTS drizzle CASCADE`)
    await h.db.execute(sql`CREATE SCHEMA public`)
    await migrate(h.db, { migrationsFolder: MIGRATIONS_DIR })
    await seedCatalogue(h.db, loadDataset())
    h.base = await h.listen()
  })
  after(async () => {
    for (const server of servers) {
      server.close()
      if ('closeAllConnections' in server) server.closeAllConnections()
    }
    await connection.close()
  })
  return h
}
