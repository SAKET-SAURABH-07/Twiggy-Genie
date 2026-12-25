import { promisify } from 'node:util'
import { randomBytes, scrypt as scryptCb, timingSafeEqual } from 'node:crypto'
import { AppError } from './errors.ts'

const scrypt = promisify(scryptCb) as (
  password: string | Buffer,
  salt: string | Buffer,
  keylen: number,
  options?: { N?: number; r?: number; p?: number; maxmem?: number },
) => Promise<Buffer>

const N = 32768
const r = 8
const p = 1
const keylen = 64
const saltBytes = 16
const maxmem = 64 * 1024 * 1024
const MAX_PASSWORD_BYTES = 1024
const MAX_CONCURRENT_SCRYPT = 2
const MAX_SCRYPT_QUEUE = 16

/** Exact-length valid scrypt hash used for dummy timing-pad verification on unknown users. */
export const DUMMY_PASSWORD_HASH =
  `scrypt$v=1$N=${N},r=${r},p=${p},keylen=${keylen}$` +
  `${Buffer.alloc(saltBytes).toString('base64url')}$` +
  `${Buffer.alloc(keylen).toString('base64url')}`

let activeScrypt = 0
const waiters: Array<() => void> = []

async function withScryptSlot<T>(fn: () => Promise<T>): Promise<T> {
  // A finishing call hands its slot straight to the next waiter, so a newcomer can never slip in
  // between the release and the waiter resuming and push concurrency past the limit.
  if (activeScrypt >= MAX_CONCURRENT_SCRYPT) {
    if (waiters.length >= MAX_SCRYPT_QUEUE) {
      throw new AppError(503, 'AUTH_BUSY', 'Authentication is temporarily busy. Please retry shortly.')
    }
    await new Promise<void>((resolve) => waiters.push(resolve))
  } else {
    activeScrypt += 1
  }
  try {
    return await fn()
  } finally {
    const next = waiters.shift()
    if (next) next()
    else activeScrypt -= 1
  }
}

export type PasswordHash = string

export async function hashPassword(password: string): Promise<PasswordHash> {
  if (typeof password !== 'string' || password.length < 8 || Buffer.byteLength(password, 'utf8') > MAX_PASSWORD_BYTES) {
    throw new AppError(400, 'INVALID_PASSWORD', 'Password must be between 8 characters and 1024 bytes.')
  }
  const salt = randomBytes(saltBytes)
  const derived = await withScryptSlot(() => scrypt(password, salt, keylen, { N, r, p, maxmem }))
  return `scrypt$v=1$N=${N},r=${r},p=${p},keylen=${keylen}$${salt.toString('base64url')}$${derived.toString('base64url')}`
}

export async function verifyPassword(password: string, stored: string | null | undefined): Promise<boolean> {
  if (typeof password !== 'string' || password.length === 0 || Buffer.byteLength(password, 'utf8') > MAX_PASSWORD_BYTES) {
    return false
  }
  if (!stored || typeof stored !== 'string') return false
  const parts = stored.split('$')
  if (parts.length !== 5 || parts[0] !== 'scrypt' || parts[1] !== 'v=1') return false
  const params = parts[2] as string
  const saltB64 = parts[3] as string
  const hashB64 = parts[4] as string
  const paramObj: Record<string, number> = {}
  for (const kv of params.split(',')) {
    const [k, v] = kv.split('=')
    if (!k || !v) return false
    paramObj[k] = Number(v)
  }
  if (paramObj['N'] !== N || paramObj['r'] !== r || paramObj['p'] !== p || paramObj['keylen'] !== keylen) return false
  let salt: Buffer
  let expected: Buffer
  try {
    salt = Buffer.from(saltB64, 'base64url')
    expected = Buffer.from(hashB64, 'base64url')
  } catch {
    return false
  }
  if (salt.length !== saltBytes || expected.length !== keylen) return false
  try {
    const derived = await withScryptSlot(() => scrypt(password, salt, keylen, { N, r, p, maxmem }))
    if (derived.length !== expected.length) return false
    return timingSafeEqual(derived, expected)
  } catch (error) {
    if (error instanceof AppError) throw error
    return false
  }
}
