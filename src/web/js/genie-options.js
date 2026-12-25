// Finds the dishes a Genie reply really offers, so that each "Add" card stands for one written option.
import { dishParts } from './format.js'

const MAX_CARDS = 8
const SIZE = /^\s*[(,–—-]\s*(Regular|Large|Special|Combo)(?![\p{L}\p{N}])/iu
const unique = (list) => [...new Set(list)]
const escaped = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/\s+/g, '\\s+')

/** Where the reply names a known dish or restaurant. Longer names win: "Mysore Masala Dosa" is not "Masala Dosa". */
function namesIn(dishNames, placeNames) {
  const known = new Map([...dishNames.map((name) => [name.toLowerCase(), { type: 'dish', name }]), ...placeNames.map((name) => [name.toLowerCase(), { type: 'place', name }])])
  const names = [...known.keys()].sort((a, b) => b.length - a.length).map(escaped)
  const pattern = new RegExp(`(?<![\\p{L}\\p{N}])(?:${names.join('|')})(?![\\p{L}\\p{N}])`, 'giu')
  return (text) => [...text.matchAll(pattern)].map((m) => ({ ...known.get(m[0].toLowerCase().replace(/\s+/g, ' ')), at: m.index, end: m.index + m[0].length }))
}
const placesOf = (found) => unique(found.filter((m) => m.type === 'place').map((m) => m.name))

/** Cuts the reply into options: a sentence or list line that names a dish, plus the lines that only add to it. */
function optionsIn(reply, find) {
  const options = []
  let open = null
  let heading = null
  for (const raw of reply.split('\n')) {
    if (!raw.trim()) { open = null; continue }
    const indent = raw.search(/\S/)
    const line = raw.replace(/[*_`]/g, '').replace(/^\s*(?:[-•#]+|\d+[.)])\s+/, '').trim()
    for (const [i, text] of line.split(/(?<=[.!?।])\s+/).entries()) {
      const depth = indent + (i > 0 ? 1 : 0)
      const found = find(text)
      const places = placesOf(found)
      if (found.some((m) => m.type === 'dish')) options.push(open = { text, depth, heading })
      else if (open && (places.length === 0 || (placesOf(find(open.text)).length === 0 && (!open.heading || depth > open.depth)))) open.text += ` ${text}`
      // "From Urban Junction 109:" speaks for the dishes below it. Two restaurants in one heading speak for none.
      else if (places.length > 0) { heading = places.length === 1 ? places[0] : null; open = null }
    }
  }
  return options
}

/** The one returned dish that this name, size and price describe, or null when they do not settle it. */
function pick(dishes, size, text) {
  const amounts = [...text.matchAll(/(?:₹|\bRs\.?)\s*(\d[\d,]*(?:\.\d+)?)/gi)].map((m) => Number(m[1].replace(/,/g, '')))
  const sized = size ? dishes.filter((d) => dishParts(d.name).option.toLowerCase() === size.toLowerCase()) : dishes
  const priced = sized.filter((d) => amounts.includes(d.pricePaise / 100) || amounts.includes(Math.trunc(d.pricePaise / 100)))
  // A name alone is not an offer: the reply has to give the size or the price as well.
  let left = priced.length > 0 ? priced : size ? sized : []
  const narrow = (value, test) => { const kept = value === undefined ? [] : left.filter((d) => test(d, Number(value))); if (kept.length > 0) left = kept }
  narrow(/(\d+)\s*min/i.exec(text)?.[1], (d, n) => d.etaMinutes === n)
  narrow(/spice level\s*(\d)/i.exec(text)?.[1] ?? /(\d)\s*\/\s*5/.exec(text)?.[1], (d, n) => d.spiceLevel === n)
  if (!size) narrow(0, (d) => dishParts(d.name).option === 'Classic')
  return left.every((d) => d.pricePaise === left[0].pricePaise) ? left[0] ?? null : null
}

/**
 * The returned dishes this reply offers, in the order it writes them. A dish, its restaurant and its price must
 * belong to the same option. When the reply leaves the restaurant open, there is no card: nothing is guessed.
 * `dishes` are the results of this turn: { id, name, pricePaise, etaMinutes, spiceLevel, restaurantName, … }.
 */
export function offeredDishes(reply, dishes) {
  if (dishes.length === 0) return []
  const find = namesIn(unique(dishes.map((d) => dishParts(d.name).dish)), unique(dishes.map((d) => d.restaurantName)))
  const named = placesOf(find(reply.replace(/[*_`]/g, '')))
  const offered = new Map()
  for (const { text, heading } of optionsIn(reply, find)) {
    const found = find(text)
    const at = found.flatMap((m, i) => (m.type === 'dish' ? [i] : []))
    // "At X: A, B" puts the restaurant first; "A at X, B at Y" puts it after the dish.
    const placeFirst = found[0].type === 'place'
    const own = at.map((i, n) => found.slice(...(placeFirst ? [n > 0 ? at[n - 1] + 1 : 0, i] : [i + 1, at[n + 1] ?? found.length])))
    // "A and B at X", or "At X: A, B": a dish without its own restaurant shares its neighbour's.
    if (placeFirst) own.forEach((list, n) => { if (list.length === 0) own[n] = own[n - 1] })
    else for (let n = own.length - 2; n >= 0; n--) if (own[n].length === 0) own[n] = own[n + 1]
    for (const [n, i] of at.entries()) {
      const fallback = heading ?? (named.length === 1 ? named[0] : null)
      const places = own[n].length > 0 ? own[n] : fallback ? [{ name: fallback }] : []
      const stop = found.find((m) => m.at > found[i].at && (m.type === 'dish' || placeFirst))?.at ?? text.length
      const span = at.length === 1 ? text : text.slice(found[i].at, stop)
      for (const place of places) {
        // "A at X (₹184) or Y (₹228)": each restaurant goes with the price written after it.
        const after = place.at === undefined || placeFirst ? '' : text.slice(place.at, found.find((m) => m.at > place.at)?.at ?? text.length)
        const dish = pick(
          dishes.filter((d) => d.restaurantName === place.name && dishParts(d.name).dish === found[i].name),
          SIZE.exec(text.slice(found[i].end))?.[1],
          places.length > 1 && /₹|\bRs/i.test(after) ? after : span,
        )
        if (dish && !offered.has(dish.id)) offered.set(dish.id, dish)
      }
    }
  }
  return [...offered.values()].slice(0, MAX_CARDS)
}
