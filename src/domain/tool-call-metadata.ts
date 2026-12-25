export const REDACTED_VALUE = '[REDACTED]'

// Normalised (lowercase, no '-' or '_') key names that are never safe to persist.
// Optional hash/digest suffixes cover password_hash, tokenHash and similar keys.
const SENSITIVE_KEY_SUFFIX =
  /(authorization|cookie|password|passwd|secret|apikey|token|credential|privatekey|sessionid)(?:hash|hashes|digest)?$/

const BEARER_PATTERN = /\bBearer\s+[A-Za-z0-9._~+/=-]+/gi
const URL_SECRET_PATTERN =
  /([?&](?:access_token|refresh_token|password_hash|token_hash|token|api_key|key|secret|password)=)[^&#\s]+/gi
const TWIGGY_TOKEN_PATTERN = /(?<![A-Za-z0-9])tg_[A-Za-z0-9_-]{16,}/g
const JWT_PATTERN = /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g

function isSensitiveKey(key: string): boolean {
  const normalized = key.toLowerCase().replace(/[-_]/g, '')
  return SENSITIVE_KEY_SUFFIX.test(normalized)
}

function sanitizeString(value: string): string {
  return value
    .replace(BEARER_PATTERN, `Bearer ${REDACTED_VALUE}`)
    .replace(URL_SECRET_PATTERN, `$1${REDACTED_VALUE}`)
    .replace(TWIGGY_TOKEN_PATTERN, REDACTED_VALUE)
    .replace(JWT_PATTERN, REDACTED_VALUE)
}

function sanitizeValue(value: unknown, seen: WeakSet<object>): unknown {
  if (typeof value === 'string') return sanitizeString(value)
  if (typeof value === 'bigint') return value.toString()
  if (value === null || typeof value !== 'object') return value
  if (seen.has(value)) return '[Circular]'
  seen.add(value)
  try {
    if (Array.isArray(value)) {
      return value.map((item) => sanitizeValue(item, seen))
    }
    if (value instanceof Date) return value.toISOString()
    const out: Record<string, unknown> = {}
    for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
      out[key] = isSensitiveKey(key) ? REDACTED_VALUE : sanitizeValue(child, seen)
    }
    return out
  } finally {
    seen.delete(value)
  }
}

/**
 * Returns a JSON-safe deep copy of tool-call metadata with credentials removed:
 * sensitive object keys are replaced wholesale, and bearer tokens, JWTs, Twiggy
 * bearer tokens and common URL secret query parameters are redacted in strings.
 * Input is never mutated. Use before storing `messages.tool_calls`.
 */
export function sanitizeToolCallMetadata<T>(value: T): T {
  return sanitizeValue(value, new WeakSet<object>()) as T
}
