// Photos are illustrative (see photos/CREDITS.txt). A dish with no fair match gets a plain tile.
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
  'Quinoa Salad': 'salad', 'Grilled Chicken Bowl': 'bowl', 'Veg Thali (Coastal)': 'thali-dark',
}
const CUISINE_PHOTO = {
  Biryani: 'mutton-biryani', 'South Indian': 'dosa', 'North Indian': 'curries', Chinese: 'fried-rice', Seafood: 'seafood-curry',
  Healthy: 'salad', 'Street Food': 'chaat', Desserts: 'thali',
}

const image = (name, className, eager) =>
  html`<img class="${className}" src="/photos/${name}.webp" alt="" ${eager ? html`fetchpriority="high"` : html`loading="lazy"`} decoding="async">`

export function dishPhoto(name, className = 'ph') {
  const { dish } = dishParts(name)
  const photo = DISH_PHOTO[dish]
  return photo ? image(photo, className) : html`<span class="${className} tile" aria-hidden="true">${dish[0]}</span>`
}

export function restaurantPhotoName(restaurant) {
  const first = (restaurant.matchingDishes ?? []).map((dish) => DISH_PHOTO[dishParts(dish.name).dish]).find(Boolean)
  return first ?? CUISINE_PHOTO[restaurant.cuisine] ?? 'curries'
}
export const restaurantPhoto = (restaurant, className = 'ph') => image(restaurantPhotoName(restaurant), className)
export const photo = image
