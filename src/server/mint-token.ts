import { mintToken } from '../domain/auth.ts'

const userId = process.argv[2]
if (!userId) {
  console.error('usage: npm run token -- <user-id>')
  process.exit(1)
}
const { token, record } = mintToken(userId)
console.log(JSON.stringify({ token, record }, null, 2))
