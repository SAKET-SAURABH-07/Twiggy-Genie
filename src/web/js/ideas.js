// Words that depend on the hour: the greeting on Explore and the first things to say to Genie.
import { hourInIndia } from './format.js'

export function mealName() {
  const hour = hourInIndia()
  return hour < 11 ? 'Breakfast' : hour < 16 ? 'Lunch' : hour < 19 ? 'Snacks' : 'Dinner'
}

/** Things to say to Genie. `ideas` are the customer's usual and the weather, when they are known. */
export function starters(ideas) {
  const hour = hourInIndia()
  const meal = hour < 11 ? 'A light South Indian breakfast' : hour < 16 ? 'A filling lunch under ₹300' : hour < 19 ? 'An evening snack, something chatpata' : 'Dinner for two, nothing too spicy'
  const first = ideas?.usual?.dishes.length ? `My usual from ${ideas.usual.restaurant.name}` : null
  const rain = ideas?.now.basis === 'time_and_weather' && ideas.now.weather.kind === 'rain' ? 'It’s raining. Something hot and crisp please' : null
  return [first, rain ?? meal, 'Something spicy that arrives within 30 minutes', 'Kuch teekha khana hai, 300 ke andar', 'Something sweet to finish the day'].filter(Boolean).slice(0, 4)
}
