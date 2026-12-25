import { AppError } from './errors.ts'

/** Flat delivery fee: ₹30.00 in paise. */
export const DELIVERY_FEE_PAISE = 3000

/** High-value acknowledgement threshold: strictly greater than ₹2,000.00. */
export const HIGH_VALUE_THRESHOLD_PAISE = 200000

const MAX_PAISE = 9_999_999_999 // numeric(10,2) upper bound

/**
 * Parses a PostgreSQL numeric(10,2) string (for example "343.00") into integer
 * paise without floating-point arithmetic. Rejects malformed values.
 */
export function parseMoneyToPaise(value: unknown): number {
  if (typeof value !== 'string') {
    throw new AppError(500, 'INVALID_MONEY', 'Money value is not in a valid format.')
  }
  const trimmed = value.trim()
  if (!/^\d{1,8}(?:\.\d{1,2})?$/.test(trimmed)) {
    throw new AppError(500, 'INVALID_MONEY', 'Money value is not in a valid format.')
  }
  const [wholePart, fractionPart = ''] = trimmed.split('.')
  const whole = Number(wholePart)
  const cents = Number((fractionPart + '00').slice(0, 2))
  const paise = whole * 100 + cents
  if (!Number.isSafeInteger(paise) || paise < 0 || paise > MAX_PAISE) {
    throw new AppError(500, 'INVALID_MONEY', 'Money value is out of range.')
  }
  return paise
}

/** Formats non-negative integer paise as a numeric(10,2) string. */
export function formatPaise(paise: number): string {
  if (!Number.isSafeInteger(paise) || paise < 0 || paise > MAX_PAISE) {
    throw new AppError(500, 'INVALID_MONEY', 'Money value is out of range.')
  }
  const whole = Math.floor(paise / 100)
  const cents = String(paise % 100).padStart(2, '0')
  return `${whole}.${cents}`
}

/** Formats paise as a display string such as "₹1,234.50". */
export function displayRupees(paise: number): string {
  return `₹${formatPaise(paise)}`
}

export function isHighValue(totalPaise: number): boolean {
  return totalPaise > HIGH_VALUE_THRESHOLD_PAISE
}
