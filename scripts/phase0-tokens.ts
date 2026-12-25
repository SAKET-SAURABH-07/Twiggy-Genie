import { writeFileSync } from 'node:fs'
import { mintToken } from '../src/domain/auth.ts'

const a = mintToken('phase0-alice')
const b = mintToken('phase0-bob')
const records = JSON.stringify([a.record, b.record])
// 'wx' refuses to overwrite; the file is git-ignored and holds the only copy of the raw tokens.
writeFileSync('.env.phase0.local', `TOKEN_A=${a.token}\nTOKEN_B=${b.token}\nAUTH_TOKENS='${records}'\n`, { flag: 'wx', mode: 0o600 })
console.log(`Raw tokens saved to .env.phase0.local (not printed). Expire: ${a.record.expires_at}`)
console.log(`\nPaste as AUTH_TOKENS in Render, without quotes:\n${records}`)
