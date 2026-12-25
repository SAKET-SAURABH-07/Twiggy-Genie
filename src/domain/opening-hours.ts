const IST_TIME = new Intl.DateTimeFormat('en-GB', {
  timeZone: 'Asia/Kolkata',
  hour: '2-digit',
  minute: '2-digit',
  hour12: false,
  hourCycle: 'h23',
})

/** Minutes since midnight in Asia/Kolkata for the given instant. */
export function istMinutes(now: Date): number {
  const parts = IST_TIME.formatToParts(now)
  const rawHour = Number(parts.find((part) => part.type === 'hour')?.value ?? 'NaN')
  const minute = Number(parts.find((part) => part.type === 'minute')?.value ?? 'NaN')
  if (!Number.isInteger(rawHour) || !Number.isInteger(minute)) {
    throw new Error('Unable to resolve Asia/Kolkata time')
  }
  // Normalize 24 -> 0 in case an older ICU build ignores hourCycle: 'h23'.
  const hour = rawHour % 24
  return hour * 60 + minute
}

const HOURS_PATTERN = /^([01]\d|2[0-3]):([0-5]\d)-([01]\d|2[0-3]):([0-5]\d)$/

/** Parses "HH:MM-HH:MM" into minutes. Returns null for malformed input. */
export function parseOpenHours(openHours: string): { start: number; end: number } | null {
  if (typeof openHours !== 'string') return null
  const match = HOURS_PATTERN.exec(openHours)
  if (!match) return null
  const start = Number(match[1]) * 60 + Number(match[2])
  const end = Number(match[3]) * 60 + Number(match[4])
  return { start, end }
}

/**
 * True when `now` (in Asia/Kolkata) falls in [start, end). Windows whose end is
 * earlier than their start cross midnight, for example 18:00-02:00.
 * Malformed or zero-length windows fail closed.
 */
export function isWithinOpenHours(openHours: string, now: Date): boolean {
  const window = parseOpenHours(openHours)
  if (!window) return false
  const { start, end } = window
  if (start === end) return false
  const current = istMinutes(now)
  if (start < end) return current >= start && current < end
  return current >= start || current < end
}

/** A restaurant is orderable only when is_open is true AND local hours match. */
export function isRestaurantOrderable(
  restaurant: { isOpen: boolean; openHours: string },
  now: Date,
): boolean {
  if (restaurant.isOpen !== true) return false
  return isWithinOpenHours(restaurant.openHours, now)
}
