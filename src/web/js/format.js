export const rupees = (paise) =>
  `₹${(paise / 100).toLocaleString('en-IN', { minimumFractionDigits: paise % 100 ? 2 : 0, maximumFractionDigits: 2 })}`

const clock = new Intl.DateTimeFormat('en-IN', { hour: 'numeric', minute: '2-digit', hour12: true, timeZone: 'Asia/Kolkata' })
const day = new Intl.DateTimeFormat('en-IN', { day: 'numeric', month: 'short', timeZone: 'Asia/Kolkata' })
const dayKey = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata' })

export const time = (iso) => clock.format(new Date(iso))
export function when(iso) {
  const key = dayKey.format(new Date(iso))
  if (key === dayKey.format(new Date())) return `Today, ${time(iso)}`
  if (key === dayKey.format(new Date(Date.now() - 86_400_000))) return `Yesterday, ${time(iso)}`
  return `${day.format(new Date(iso))}, ${time(iso)}`
}
export const hourInIndia = () => Number(new Intl.DateTimeFormat('en-GB', { hour: '2-digit', hour12: false, timeZone: 'Asia/Kolkata' }).format(new Date())) % 24

/** "23:00" → "11 pm" */
function shortTime(hhmm) {
  const [h, m] = hhmm.split(':').map(Number)
  return `${h % 12 || 12}${m ? `:${String(m).padStart(2, '0')}` : ''} ${h % 24 < 12 ? 'am' : 'pm'}`
}
export function openText(restaurant) {
  const [opens, closes] = restaurant.openHours.split('-')
  if (restaurant.isOrderable) return `Open until ${shortTime(closes)}`
  return restaurant.isOpen ? `Closed, opens ${shortTime(opens)}` : 'Closed today'
}

const VARIANT = / \((Regular|Large|Special|Combo)\)$/
/** The dataset stores sizes in the name: "Masala Dosa (Large)" is dish "Masala Dosa", option "Large". */
export const dishParts = (name) => ({ dish: name.replace(VARIANT, ''), option: VARIANT.exec(name)?.[1] ?? 'Classic' })

const SPICE = ['No spice', 'Mild', 'Medium', 'Hot', 'Very hot', 'Extremely hot']
export const spice = (level) => SPICE[level] ?? 'Spice not listed'

// What the menu records about an option, in the order that says most when choosing.
const OPTION_FACTS = [(o) => spice(o.spiceLevel), (o) => `${o.etaMinutes} min`, (o) => rupees(o.pricePaise), (o) => `★ ${o.rating}`]
/**
 * A label for each option of one dish. The menu can list the same size twice, with another price, spice or time.
 * Those get the recorded fact that tells them apart ("Regular · 44 min"); a size listed once keeps its plain name.
 */
export function optionLabels(options) {
  return options.map((option) => {
    const twins = options.filter((o) => o.option === option.option)
    if (twins.length === 1) return option.option
    const separate = (facts) => new Set(twins.map((o) => facts.map((fact) => fact(o)).join())).size === twins.length
    let facts = OPTION_FACTS.filter((fact) => separate([fact])).slice(0, 1)
    if (facts.length === 0) for (const fact of OPTION_FACTS) if (!separate(facts)) facts = [...facts, fact]
    return [option.option, ...facts.map((fact) => fact(option))].join(' · ')
  })
}

export const DIETS = { veg: 'Vegetarian', eggetarian: 'Vegetarian and egg', nonveg: 'Non-vegetarian', jain: 'Jain' }
export const DIET_SHORT = { veg: 'veg', eggetarian: 'veg and egg', nonveg: 'veg and non-veg', jain: 'Jain' }
export const ALLERGENS = { dairy: 'Dairy', egg: 'Egg', gluten: 'Gluten', peanut: 'Peanut', shellfish: 'Shellfish', soy: 'Soy', tree_nut: 'Tree nuts' }
export const allergenText = (list) => (list.length ? `Contains ${list.map((a) => ALLERGENS[a]?.toLowerCase() ?? a).join(', ')}` : 'No listed allergens')
/** What was told to Genie but has no label to check, for the customer alone. Empty when there is nothing to say. */
export function uncheckedText(notice) {
  const { uncheckedAllergens = [], allergyUnspecified = false, uncheckedDiets = [] } = notice ?? {}
  return [
    allergyUnspecified ? 'You told Genie about an allergy without saying what to. Tell Genie which one before you order.' : '',
    uncheckedAllergens.length ? `You told Genie to avoid ${uncheckedAllergens.join(', ')}. Dishes here have no label for that, so they aren’t checked for it. Order in Genie, or ask the restaurant.` : '',
    uncheckedDiets.length ? `You told Genie you need ${uncheckedDiets.join(', ')} food. Dishes here have no label for that, so please ask the restaurant.` : '',
  ].filter(Boolean).join(' ')
}
const FITS_DIET = { veg: (d) => d.vegType === 'veg', eggetarian: (d) => d.vegType !== 'nonveg', jain: (d) => d.jainFriendly, nonveg: () => true }
/** Which rule a cart dish breaks: one saved in the profile, or one told to Genie. */
export function misfitText(item, profile) {
  const names = (list) => list.map((a) => ALLERGENS[a]?.toLowerCase() ?? a).join(', ')
  if (item.ineligibilityReason === 'ALLERGEN') {
    const saved = item.allergens.filter((a) => profile.allergens.includes(a))
    if (saved.length) return `Contains ${names(saved)}, in your saved allergens`
    return item.allergens.length === 1 ? `Contains ${names(item.allergens)}, which you told Genie to avoid` : `Contains ${names(item.allergens)}. You told Genie to avoid at least one of these`
  }
  return FITS_DIET[profile.dietaryPreference]?.(item) === false ? `Doesn’t fit your saved ${DIET_SHORT[profile.dietaryPreference]} diet` : 'Doesn’t fit the diet you told Genie about'
}
export const CITIES = ['Bengaluru', 'Chennai', 'Delhi', 'Hyderabad', 'Mumbai', 'Pune']
export const plural = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`
export const orderNumber = (id) => id.slice(0, 8).toUpperCase()

export const STATUS = {
  PLACED: { title: 'Waiting for the restaurant', step: 'Order placed' },
  ACCEPTED: { title: 'Accepted. Cooking starts soon.', step: 'Accepted by the restaurant' },
  PREPARING: { title: 'Being prepared', step: 'Being prepared' },
  OUT_FOR_DELIVERY: { title: 'On its way', step: 'Out for delivery' },
  DELIVERED: { title: 'Delivered', step: 'Delivered' },
  CANCELLED: { title: 'Cancelled', step: 'Cancelled' },
}
