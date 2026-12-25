import type { Database } from '../db/client.ts'
import { searchRestaurants } from './catalogue-service.ts'
import { CITY_CENTRES } from './delivery-eta.ts'
import { requireSupportedCity, type SupportedCity } from './guardrails.ts'
import { requireProfileRow } from './profile-service.ts'

export type Weather = { temperatureC: number; kind: 'rain' | 'hot' | 'cold' | 'mild' }
export type Meal = 'breakfast' | 'lunch' | 'snacks' | 'dinner' | 'late'

export type SuggestionsDto = {
  headline: string
  meal: Meal
  weather: Weather | null
  /** What the choice was based on, so the page never implies live weather it does not have. */
  basis: 'time' | 'time_and_weather'
  dishes: Array<{ id: string; name: string; vegType: string; pricePaise: number; etaMinutes: number; restaurantId: string; restaurantName: string }>
}

const istHour = (now: Date) => (now.getUTCHours() + 5 + (now.getUTCMinutes() >= 30 ? 1 : 0)) % 24

export function mealAt(now: Date): Meal {
  const hour = istHour(now)
  if (hour >= 5 && hour < 11) return 'breakfast'
  if (hour >= 11 && hour < 16) return 'lunch'
  if (hour >= 16 && hour < 19) return 'snacks'
  if (hour >= 19 && hour < 23) return 'dinner'
  return 'late'
}

const MEAL_DISHES: Record<Meal, string[]> = {
  breakfast: ['Idli Sambar', 'Masala Dosa', 'Rava Upma', 'Aloo Paratha', 'Medu Vada'],
  lunch: ['Thali', 'Biryani', 'Dal Makhani', 'Lemon Rice', 'Paneer Butter Masala'],
  snacks: ['Pani Puri', 'Vada Pav', 'Bhel Puri', 'Kathi Roll', 'Pav Bhaji'],
  dinner: ['Biryani', 'Butter Chicken', 'Kadai Paneer', 'Dal Makhani', 'Masala Dosa'],
  late: ['Fried Rice', 'Kathi Roll', 'Hakka Noodles', 'Pav Bhaji', 'Masala Dosa'],
}
const WEATHER_DISHES: Record<Weather['kind'], string[]> = {
  rain: ['Vada Pav', 'Pav Bhaji', 'Manchurian', 'Medu Vada', 'Masala Dosa'],
  hot: ['Bhel Puri', 'Fruit Custard', 'Sprouts Chaat', 'Quinoa Salad', 'Lemon Rice'],
  cold: ['Biryani', 'Dal Makhani', 'Rogan Josh', 'Gulab Jamun', 'Paneer Butter Masala'],
  mild: [],
}
const MEAL_WORD: Record<Meal, string> = { breakfast: 'breakfast', lunch: 'lunch', snacks: 'an evening snack', dinner: 'dinner', late: 'a late bite' }

export function headlineFor(meal: Meal, weather: Weather | null): string {
  const word = MEAL_WORD[meal]
  if (weather?.kind === 'rain') return `Rain outside. Something hot for ${word}?`
  if (weather?.kind === 'hot') return `${weather.temperatureC}° out there. Something light for ${word}?`
  if (weather?.kind === 'cold') return `${weather.temperatureC}° and chilly. Something warming for ${word}?`
  return `Good right now for ${word}`
}

/**
 * Current weather for a city from Open-Meteo (free, no key). Kept for 30 minutes; if the service is slow,
 * down or over its limit, suggestions quietly use the time of day alone.
 */
export function createWeather(fetchFn: typeof fetch | null, now: () => number = Date.now) {
  const cache = new Map<SupportedCity, { value: Weather | null; until: number }>()
  return async (city: SupportedCity): Promise<Weather | null> => {
    if (!fetchFn) return null
    const cached = cache.get(city)
    if (cached && cached.until > now()) return cached.value
    let value: Weather | null = null
    try {
      const { lat, lng } = CITY_CENTRES[city]
      const response = await fetchFn(
        `https://api.open-meteo.com/v1/forecast?latitude=${lat}&longitude=${lng}&current=temperature_2m,precipitation,weather_code`,
        { signal: AbortSignal.timeout(2_500) },
      )
      const current = response.ok ? ((await response.json()) as { current?: Record<string, unknown> }).current : undefined
      value = readWeather(current)
    } catch {
      // Weather is a nicety; it must never delay or break ordering.
    }
    cache.set(city, { value, until: now() + (value ? 30 : 10) * 60_000 })
    return value
  }
}
export type WeatherLookup = ReturnType<typeof createWeather>

export function readWeather(current: Record<string, unknown> | undefined): Weather | null {
  const temperature = current?.['temperature_2m']
  if (typeof temperature !== 'number' || !Number.isFinite(temperature)) return null
  const code = Number(current?.['weather_code'] ?? 0)
  // WMO codes: 51-67 drizzle and rain, 80-82 showers, 95-99 thunderstorms.
  const raining = Number(current?.['precipitation'] ?? 0) > 0 || (code >= 51 && code <= 67) || (code >= 80 && code <= 82) || code >= 95
  return { temperatureC: Math.round(temperature), kind: raining ? 'rain' : temperature >= 32 ? 'hot' : temperature <= 18 ? 'cold' : 'mild' }
}

/** Up to four real, open, eligible dishes that suit the moment. The usual diet and allergen rules apply. */
export async function getSuggestions(db: Database, userId: string, now: Date, weatherOf: WeatherLookup): Promise<SuggestionsDto> {
  const profile = await requireProfileRow(db, userId)
  const city = requireSupportedCity(profile.city)
  const meal = mealAt(now)
  const weather = await weatherOf(city)
  const useWeather = weather !== null && weather.kind !== 'mild'
  const wanted = [...new Set([...(useWeather ? WEATHER_DISHES[weather.kind] : []), ...MEAL_DISHES[meal]])]
  const dishes: SuggestionsDto['dishes'] = []
  for (const dishQuery of wanted) {
    const { restaurants } = await searchRestaurants(db, userId, { city, openNow: true, dishQuery, limit: 1 }, now)
    const restaurant = restaurants[0]
    const dish = restaurant?.matchingDishes?.[0]
    if (!restaurant || !dish || dishes.some((d) => d.id === dish.id)) continue
    dishes.push({
      id: dish.id, name: dish.name, vegType: dish.vegType, pricePaise: dish.pricePaise, etaMinutes: dish.etaMinutes,
      restaurantId: restaurant.id, restaurantName: restaurant.name,
    })
    if (dishes.length === 4) break
  }
  return { headline: headlineFor(meal, useWeather ? weather : null), meal, weather, basis: useWeather ? 'time_and_weather' : 'time', dishes }
}
