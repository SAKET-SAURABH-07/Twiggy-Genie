import { AppError } from './errors.ts'

/**
 * Fixed-window counter held in process memory. It slows password guessing and runaway LLM spend on a
 * single instance; a multi-instance deployment would need a shared store (see ARCHITECTURE.md).
 */
export function createRateLimiter(options: { limit: number; windowMs: number; maxKeys?: number; now?: () => number }) {
  const now = options.now ?? Date.now
  const maxKeys = options.maxKeys ?? 10_000
  const windows = new Map<string, { count: number; resetAt: number }>()

  const current = (key: string) => {
    const entry = windows.get(key)
    if (entry && entry.resetAt > now()) return entry
    windows.delete(key)
    return undefined
  }

  return {
    /** Throws 429 when the key has used up its window. Does not count this call. */
    check(key: string, message: string): void {
      const entry = current(key)
      if (!entry || entry.count < options.limit) return
      const error = new AppError(429, 'TOO_MANY_REQUESTS', message)
      error.retryAfterSeconds = Math.max(1, Math.ceil((entry.resetAt - now()) / 1000))
      throw error
    },
    hit(key: string): void {
      const entry = current(key)
      if (entry) {
        entry.count++
        return
      }
      // Bounded memory: drop the oldest window rather than growing without limit.
      if (windows.size >= maxKeys) {
        const oldest = windows.keys().next().value
        if (oldest !== undefined) windows.delete(oldest)
      }
      windows.set(key, { count: 1, resetAt: now() + options.windowMs })
    },
    clear(key: string): void {
      windows.delete(key)
    },
  }
}

export type RateLimiter = ReturnType<typeof createRateLimiter>
