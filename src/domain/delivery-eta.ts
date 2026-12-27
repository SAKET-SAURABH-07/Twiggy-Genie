import { areaInAddress } from './delivery-areas.ts'
import type { SupportedCity } from './guardrails.ts'

/**
 * Delivery ETA = dish preparation time + distance-based travel time.
 *
 * Travel time is estimated from the great-circle distance between the restaurant's dataset
 * coordinates and the customer:
 *   road km = haversine km x ROAD_FACTOR,  minutes = road km / AVERAGE_SPEED_KMPH x 60
 *
 * The customer's point is, in order of preference:
 *   1. `customer_location`: coordinates the customer saved on their profile.
 *   2. `address_area`: the centre of a well-known area named in their typed address (`delivery-areas.ts`).
 *   3. `city_centre`: the reference centre of their saved city, when the address names no known area.
 *      Every response says which basis was used (`travelBasis`), and all ETAs are estimates.
 */
export type TravelBasis = 'customer_location' | 'address_area' | 'city_centre'

export type GeoPoint = { lat: number; lng: number }

export type DeliveryOrigin = GeoPoint & { basis: TravelBasis }

export type TravelEstimate = {
  travelMinutes: number
  distanceKm: number
  travelBasis: TravelBasis
}

/** City reference points (approximate civic centres); every dataset restaurant lies within 13 km of its own. */
export const CITY_CENTRES: Record<SupportedCity, GeoPoint> = {
  Bengaluru: { lat: 12.9716, lng: 77.5946 },
  Mumbai: { lat: 19.076, lng: 72.8777 },
  Delhi: { lat: 28.6139, lng: 77.209 },
  Hyderabad: { lat: 17.385, lng: 78.4867 },
  Chennai: { lat: 13.0827, lng: 80.2707 },
  Pune: { lat: 18.5204, lng: 73.8567 },
}

/** Straight lines under-count streets; 1.3 is a common urban detour factor. */
export const ROAD_FACTOR = 1.3
/** Average two-wheeler speed in city traffic. */
export const AVERAGE_SPEED_KMPH = 25
/** Coordinates further than this from the saved city's centre are not a plausible delivery point. */
export const MAX_KM_FROM_CITY_CENTRE = 40

const EARTH_RADIUS_KM = 6371

export function haversineKm(a: GeoPoint, b: GeoPoint): number {
  const rad = (deg: number) => (deg * Math.PI) / 180
  const dLat = rad(b.lat - a.lat)
  const dLng = rad(b.lng - a.lng)
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.sin(dLng / 2) ** 2
  return 2 * EARTH_RADIUS_KM * Math.asin(Math.min(1, Math.sqrt(h)))
}

export function isPlausibleDeliveryPoint(point: GeoPoint, city: SupportedCity): boolean {
  return haversineKm(point, CITY_CENTRES[city]) <= MAX_KM_FROM_CITY_CENTRE
}

export function resolveDeliveryOrigin(
  profile: { deliveryAddress?: string; deliveryLat: number | null; deliveryLng: number | null },
  city: SupportedCity,
): DeliveryOrigin {
  if (profile.deliveryLat !== null && profile.deliveryLng !== null) {
    const point = { lat: profile.deliveryLat, lng: profile.deliveryLng }
    if (isPlausibleDeliveryPoint(point, city)) return { ...point, basis: 'customer_location' }
  }
  const area = areaInAddress(profile.deliveryAddress ?? '', city)
  if (area) return { lat: area.lat, lng: area.lng, basis: 'address_area' }
  return { ...CITY_CENTRES[city], basis: 'city_centre' }
}

/**
 * `city` is the restaurant's own city. Browsing another city is allowed (ordering there is not), and
 * a ride from 500 km away means nothing, so those estimates are measured from that city's centre.
 */
export function estimateTravel(restaurant: GeoPoint & { city?: string }, customer: DeliveryOrigin): TravelEstimate {
  const centre = CITY_CENTRES[restaurant.city as SupportedCity] as GeoPoint | undefined
  const elsewhere = centre !== undefined && haversineKm(centre, customer) > MAX_KM_FROM_CITY_CENTRE
  const origin: DeliveryOrigin = elsewhere ? { ...centre, basis: 'city_centre' } : customer
  const roadKm = haversineKm(restaurant, origin) * ROAD_FACTOR
  return {
    travelMinutes: Math.max(1, Math.ceil((roadKm / AVERAGE_SPEED_KMPH) * 60)),
    distanceKm: Math.round(roadKm * 10) / 10,
    travelBasis: origin.basis,
  }
}
