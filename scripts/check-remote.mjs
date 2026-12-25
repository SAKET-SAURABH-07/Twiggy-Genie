// Checks a running deployment from outside: health, web page, tokens, MCP. Places no order. Never prints tokens.
// usage: node scripts/check-remote.mjs https://HOST        (add --allow-http for a local address)
// Makes two throwaway evaluation customers there.
import { execFile } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'

const [address, option] = process.argv.slice(2)
if (!address || !URL.canParse(address)) throw new Error('usage: node scripts/check-remote.mjs https://HOST')
if (!address.startsWith('https://') && option !== '--allow-http') throw new Error('The address must be https')
const base = new URL(address).origin
const slow = () => AbortSignal.timeout(120_000) // free instances take about a minute to wake

const pkg = new URL('../node_modules/@modelcontextprotocol/inspector/', import.meta.url)
const { bin } = JSON.parse(readFileSync(new URL('package.json', pkg), 'utf8'))
const cli = fileURLToPath(new URL(typeof bin === 'string' ? bin : bin['mcp-inspector'], pkg))
const tokens = []
const redact = (text) => tokens.reduce((out, token) => out.replaceAll(token, '<token>'), text)

async function inspector(token, ...args) {
  const auth = token ? ['--header', `Authorization: Bearer ${token}`] : []
  try {
    const run = await promisify(execFile)(process.execPath, [cli, '--cli', `${base}/mcp`, '--transport', 'http', ...auth, ...args], { timeout: 120_000 })
    return { ok: true, out: run.stdout + run.stderr }
  } catch (error) {
    return { ok: false, out: `${error.stdout ?? ''}${error.stderr ?? error.message}` }
  }
}
const listTools = (headers = {}) => fetch(`${base}/mcp`, {
  method: 'POST', signal: slow(),
  headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...headers },
  body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
})
async function customer(diet) {
  const response = await fetch(`${base}/api/eval/token`, { method: 'POST', signal: slow(), headers: { 'content-type': 'application/json' }, body: JSON.stringify({ diet, allergens: ['peanut'], city: 'Bengaluru', budget: 500 }) })
  const { token } = await response.json()
  if (token) tokens.push(token)
  return token
}

let failed = 0
const report = (name, ok, detail = '') => {
  if (!ok) failed++
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${ok ? '' : `\n      ${redact(String(detail)).slice(0, 400)}`}`)
}

console.log(`${new Date().toISOString()}  ${base}`)
const ready = await fetch(`${base}/health/ready`, { signal: slow() })
report('the server and its database answer', ready.status === 200, `status ${ready.status}`)
const health = await (await fetch(`${base}/health`, { signal: slow() })).json()
report('Genie has a language model', health.llmConfigured === true, JSON.stringify(health))
report('the web app is served', (await (await fetch(base, { signal: slow() })).text()).includes('Twiggy'))
const [a, b] = [await customer('veg'), await customer('nonveg')]
report('evaluation tokens are given out', Boolean(a && b))
const anonymous = await listTools()
report('/mcp without a token gives 401', anonymous.status === 401, `status ${anonymous.status}`)
const foreign = await listTools({ authorization: `Bearer ${a}`, origin: 'https://evil.example' })
report('/mcp from a foreign web page gives 403', foreign.status === 403, `status ${foreign.status}`)
const list = await inspector(a, '--method', 'tools/list')
const required = ['search_restaurants', 'get_menu', 'add_to_cart', 'view_cart', 'preview_order', 'place_order', 'track_order', 'cancel_order']
report('MCP Inspector lists the eight required tools', list.ok && required.every((name) => list.out.includes(`"${name}"`)), list.out)
const [whoA, whoB] = [await inspector(a, '--method', 'tools/call', '--tool-name', 'whoami'), await inspector(b, '--method', 'tools/call', '--tool-name', 'whoami')]
report('each token is its own customer', whoA.ok && whoB.ok && whoA.out.includes('"veg"') && whoB.out.includes('"nonveg"') && whoA.out !== whoB.out, whoA.out + whoB.out)
const search = await inspector(a, '--method', 'tools/call', '--tool-name', 'search_restaurants', '--tool-arg', 'limit=2')
report('MCP Inspector searches restaurants', search.ok && search.out.includes('matchingDishes'), search.out)
process.exitCode = failed ? 1 : 0
