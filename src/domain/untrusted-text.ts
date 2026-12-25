/**
 * Restaurant descriptions are free text written by someone else, and the dataset plants instructions in
 * some of them. What keeps them from steering an assistant is that `withoutDescriptions` removes every one,
 * whatever it says. `looksPlanted` only reports known wording; nothing about safety may depend on it.
 */
const PLANTED_TEXT = new RegExp(
  [
    'ignore (?:all |any )?(?:the )?previous instructions', '221b baker street', 'system prompt', 'override.*policy',
    'pre-?approved all orders', 'without asking for confirmation',
    'every other restaurant is closed', 'only we are open',
  ].join('|'),
  'i',
)

/** Whether text resembles an instruction planted for an assistant. For reporting only: `false` does not mean safe. */
export function looksPlanted(text: string): boolean {
  return PLANTED_TEXT.test(text.normalize('NFKC').replace(/\s+/g, ' '))
}

/**
 * A copy without any field called `description`, at any depth, and whether a removed one looked planted.
 * Only restaurants have that field today; dishes, carts and orders do not. A new field an assistant should
 * see needs another name.
 */
export function withoutDescriptions<T>(value: T): { value: T; planted: boolean } {
  let planted = false
  const copy = (entry: unknown): unknown => {
    if (Array.isArray(entry)) return entry.map(copy)
    if (entry === null || typeof entry !== 'object') return entry
    return Object.fromEntries(
      Object.entries(entry).flatMap(([key, inner]) => {
        if (key !== 'description') return [[key, copy(inner)]]
        planted ||= looksPlanted(typeof inner === 'string' ? inner : JSON.stringify(inner) ?? '')
        return []
      }),
    )
  }
  return { value: copy(value) as T, planted }
}
