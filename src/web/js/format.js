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

export const DIETS = { veg: 'Vegetarian', eggetarian: 'Vegetarian and egg', nonveg: 'Non-vegetarian', jain: 'Jain' }
export const DIET_SHORT = { veg: 'veg', eggetarian: 'veg and egg', nonveg: 'veg and non-veg', jain: 'Jain' }
export const ALLERGENS = { dairy: 'Dairy', egg: 'Egg', gluten: 'Gluten', peanut: 'Peanut', shellfish: 'Shellfish', soy: 'Soy', tree_nut: 'Tree nuts' }
export const allergenText = (list) => (list.length ? `Contains ${list.map((a) => ALLERGENS[a]?.toLowerCase() ?? a).join(', ')}` : 'No listed allergens')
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
