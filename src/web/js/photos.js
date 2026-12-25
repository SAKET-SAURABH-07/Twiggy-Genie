// Photos are illustrative (see photo-credits.js and photos/CREDITS.txt). A dish with no fair match gets a plain tile.
import { html } from './dom.js'
import { dishParts } from './format.js'

const DISH_PHOTO = {
  'Hyderabadi Chicken Biryani': 'chicken-biryani', 'Mutton Biryani': 'mutton-biryani', 'Egg Biryani': 'paneer-biryani',
  'Veg Dum Biryani': 'veg-biryani', 'Paneer Biryani': 'paneer-biryani', 'Masala Dosa': 'dosa', 'Mysore Masala Dosa': 'dosa',
  'Idli Sambar': 'idli', 'Medu Vada': 'idli-vada', 'Prawn Curry': 'seafood-curry', 'Crab Masala': 'seafood-curry',
  'Chettinad Chicken': 'chicken-curry', 'Butter Chicken': 'butter-chicken', 'Rogan Josh': 'rogan-josh',
  'Paneer Butter Masala': 'paneer-curry', 'Kadai Paneer': 'paneer-curry', 'Dal Makhani': 'dal', 'Chole Bhature': 'chole',
  'Aloo Paratha': 'thali', 'Pav Bhaji': 'pav-bhaji', 'Bhel Puri': 'chaat', 'Sprouts Chaat': 'chaat',
  'Schezwan Fried Rice': 'fried-rice', 'Egg Fried Rice': 'fried-rice', 'Paneer Tikka Salad': 'tikka',
  'Quinoa Salad': 'salad', 'Grilled Chicken Bowl': 'bowl', 'Veg Thali (Coastal)': 'thali',
  'Chicken Kathi Roll': 'kathi-roll', 'Chocolate Brownie': 'brownie', Dabeli: 'dabeli', 'Chilli Paneer': 'chilli-paneer', 'Fruit Custard': 'fruit-custard', 'Millet Khichdi': 'khichdi', 'Fish Fry': 'fish-fry', 'Gulab Jamun': 'gulab-jamun',
  'Jeera Rice': 'jeera-rice', 'Kung Pao Chicken': 'kung-pao', 'Lemon Rice': 'lemon-rice', 'Pani Puri': 'pani-puri', 'Peanut Chikki': 'chikki',
  Rasmalai: 'rasmalai', 'Rava Upma': 'upma', 'Vada Pav': 'vada-pav', 'Veg Hakka Noodles': 'noodles', 'Veg Manchurian': 'manchurian',
}
const CUISINE_PHOTO = {
  Biryani: 'mutton-biryani', 'South Indian': 'dosa', 'North Indian': 'curries', Chinese: 'fried-rice', Seafood: 'seafood-curry',
  Healthy: 'salad', 'Street Food': 'chaat', Desserts: 'gulab-jamun',
}

/** `small` is a square cut for thumbnails. `letter` is shown on a plain tile if the photo cannot load. */
const image = (name, className, { eager = false, small = false, letter = name[0].toUpperCase() } = {}) =>
  html`<img class="${className}" src="/photos/${small ? 'small/' : ''}${name}.webp" alt="" data-letter="${letter}" ${eager ? html`fetchpriority="high"` : html`loading="lazy"`} decoding="async">`

export function dishPhoto(name, { className = 'ph', small = true } = {}) {
  const { dish } = dishParts(name)
  const photo = DISH_PHOTO[dish]
  return photo ? image(photo, className, { small, letter: dish[0] }) : html`<span class="${className} tile" aria-hidden="true">${dish[0]}</span>`
}

export function restaurantPhotoName(restaurant) {
  const first = (restaurant.matchingDishes ?? []).map((dish) => DISH_PHOTO[dishParts(dish.name).dish]).find(Boolean)
  return first ?? CUISINE_PHOTO[restaurant.cuisine] ?? 'curries'
}
export const photo = image
