// Phase 0 checks 1 and 6 against a running server. Never prints tokens.
// usage: node --env-file=.env.phase0.local scripts/check-remote.mjs https://HOST/mcp
import { execFile } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { promisify } from 'node:util'

const [url, flag] = process.argv.slice(2)
const { TOKEN_A, TOKEN_B } = process.env
if (!url || !TOKEN_A || !TOKEN_B) throw new Error('Need a URL argument and TOKEN_A, TOKEN_B')
if (!url.startsWith('https://') && flag !== '--allow-http') throw new Error('URL must be https')

const pkg = new URL('../node_modules/@modelcontextprotocol/inspector/', import.meta.url)
const { bin } = JSON.parse(readFileSync(new URL('package.json', pkg)))
const cli = new URL(typeof bin === 'string' ? bin : bin['mcp-inspector'], pkg)
const redact = (s) => s.replaceAll(TOKEN_A, '<A>').replaceAll(TOKEN_B, '<B>')

async function inspector(token, ...args) {
  const auth = token ? ['--header', `Authorization: Bearer ${token}`] : []
  try {
    const r = await promisify(execFile)(process.execPath, [cli.pathname, '--cli', url, '--transport', 'http', ...auth, ...args], { timeout: 120_000 })
    return { ok: true, out: r.stdout + r.stderr }
  } catch (e) {
    return { ok: false, out: `${e.stdout}${e.stderr}` }
  }
}
const post = (headers = {}) =>
  fetch(url, {
    method: 'POST',
    signal: AbortSignal.timeout(120_000), // free instances take about a minute to wake
    headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...headers },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
  })

let failed = 0
const report = (name, ok, detail) => {
  if (!ok) failed++
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${ok ? '' : `\n      ${redact(detail).slice(0, 400)}`}`)
}

console.log(`${new Date().toISOString()}  ${url}`)
const anon = await post()
report('1 no token -> HTTP 401', anon.status === 401, `status ${anon.status}`)
const list = await inspector(TOKEN_A, '--method', 'tools/list')
report('1 Inspector lists whoami', list.ok && list.out.includes('"whoami"'), list.out)
const callA = await inspector(TOKEN_A, '--method', 'tools/call', '--tool-name', 'whoami')
report('1 Inspector calls whoami (A -> phase0-alice)', callA.ok && callA.out.includes('phase0-alice'), callA.out)
const none = await inspector(undefined, '--method', 'tools/list')
report('1 Inspector without token fails', !none.ok, none.out)
const callB = await inspector(TOKEN_B, '--method', 'tools/call', '--tool-name', 'whoami')
report('6 token B -> phase0-bob', callB.ok && callB.out.includes('phase0-bob') && !callB.out.includes('phase0-alice'), callB.out)
const evil = await post({ authorization: `Bearer ${TOKEN_A}`, origin: 'https://evil.example' })
report('6 foreign Origin -> 403', evil.status === 403, `status ${evil.status}`)
process.exitCode = failed ? 1 : 0
