import { createHash, randomUUID } from 'node:crypto'

/**
 * Recursively canonicalizes JSON-compatible data: object keys are sorted and
 * undefined properties are omitted (matching JSON.stringify). Array order is
 * preserved. Non-finite numbers are rejected.
 */
export function canonicalize(value: unknown): unknown {
  if (value === null) return null
  if (Array.isArray(value)) return value.map((entry) => canonicalize(entry))
  if (typeof value === 'object') {
    const source = value as Record<string, unknown>
    const result: Record<string, unknown> = {}
    for (const key of Object.keys(source).sort()) {
      const entry = source[key]
      if (entry === undefined) continue
      result[key] = canonicalize(entry)
    }
    return result
  }
  if (typeof value === 'number' && !Number.isFinite(value)) {
    throw new Error('Cannot canonicalize non-finite number')
  }
  if (typeof value === 'bigint' || typeof value === 'function' || typeof value === 'symbol') {
    throw new Error('Cannot canonicalize non-JSON value')
  }
  return value
}

export function canonicalJson(value: unknown): string {
  return JSON.stringify(canonicalize(value))
}

export function sha256Hex(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex')
}

/** Lower-case SHA-256 hex digest of the canonical JSON snapshot. */
export function hashSnapshot(snapshot: unknown): string {
  return sha256Hex(canonicalJson(snapshot))
}

export function newConfirmationId(): string {
  return randomUUID()
}

/** Returns true when `snapshot` has the basic object shape we can trust. */
export function isSnapshotObject(snapshot: unknown): snapshot is Record<string, unknown> {
  return typeof snapshot === 'object' && snapshot !== null && !Array.isArray(snapshot)
}
