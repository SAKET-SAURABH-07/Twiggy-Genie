import { isIPv4, isIPv6 } from 'node:net'
import { getConnInfo } from '@hono/node-server/conninfo'
import type { Context } from 'hono'

export type ClientAddressConfig = {
  /** The host puts its own proxy in front, so the connecting address belongs to everyone at once. */
  sharedProxy: boolean
  /** A header the operator has checked that their proxy sets itself, whatever the client sends. */
  trustedHeader?: string
}

/** One key per IPv4 address and per IPv6 /64, which is what one customer is given. Null when it is not one address. */
export function networkOf(address: string | undefined): string | null {
  const text = address?.trim().toLowerCase().replace(/^::ffff:(?=\d+\.)/, '') ?? ''
  if (isIPv4(text)) return text
  if (!isIPv6(text) || text.includes('%') || text.includes('.')) return null
  const [head, tail] = text.split('::') as [string, string?]
  const start = head ? head.split(':') : []
  const end = tail ? tail.split(':') : []
  const groups = tail === undefined ? start : [...start, ...Array<string>(8 - start.length - end.length).fill('0'), ...end]
  return `${groups.slice(0, 4).map((group) => parseInt(group, 16).toString(16)).join(':')}::/64`
}

/**
 * Who is calling, for rate limits only. Forwarding headers are ignored unless the operator names one: anybody
 * can send them, to avoid a limit or to use up another person's. Null means it is not known.
 */
export function clientNetwork(c: Context, config: ClientAddressConfig): string | null {
  if (config.trustedHeader) return networkOf(c.req.header(config.trustedHeader))
  if (config.sharedProxy) return null
  try {
    return networkOf(getConnInfo(c).remote.address)
  } catch {
    return null // Called inside this process, without a connection.
  }
}
