import type { SupportedCity } from './guardrails.ts'

/**
 * Well-known areas of the six cities, so that a typed address gives a closer delivery estimate than the
 * city centre does. The lookup happens here: no customer address is sent to any outside service.
 * Centres are approximate and come from OpenStreetMap (© OpenStreetMap contributors, ODbL), looked up
 * once by area name in December 2026. An address that names none of these falls back to the city centre.
 */
export type Area = { name: string; lat: number; lng: number; also?: string[] }

export const AREAS: Record<SupportedCity, Area[]> = {
  Bengaluru: [
    { name: 'MG Road', lat: 12.9755, lng: 77.6068, also: ['mahatma gandhi road', 'm g road'] },
    { name: 'Indiranagar', lat: 12.9733, lng: 77.6405 },
    { name: 'Koramangala', lat: 12.9357, lng: 77.6241 },
    { name: 'HSR Layout', lat: 12.9116, lng: 77.6389, also: ['hsr'] },
    { name: 'Jayanagar', lat: 12.9293, lng: 77.5824 },
    { name: 'Whitefield', lat: 12.9957, lng: 77.7579 },
    { name: 'Malleshwaram', lat: 13.0027, lng: 77.5703, also: ['malleswaram'] },
    { name: 'Rajajinagar', lat: 13.0005, lng: 77.5497 },
    { name: 'BTM Layout', lat: 12.914, lng: 77.6103, also: ['btm'] },
    { name: 'Marathahalli', lat: 12.9553, lng: 77.6984 },
    { name: 'Electronic City', lat: 12.8488, lng: 77.6483 },
    { name: 'Hebbal', lat: 13.0382, lng: 77.5919 },
    { name: 'JP Nagar', lat: 12.9097, lng: 77.5866, also: ['j p nagar'] },
    { name: 'Yelahanka', lat: 13.1007, lng: 77.5963 },
    { name: 'Banashankari', lat: 12.9278, lng: 77.5566 },
  ],
  Mumbai: [
    { name: 'Andheri', lat: 19.1197, lng: 72.8464 },
    { name: 'Bandra', lat: 19.055, lng: 72.8402 },
    { name: 'Powai', lat: 19.1187, lng: 72.9073 },
    { name: 'Dadar', lat: 19.0192, lng: 72.8428 },
    { name: 'Colaba', lat: 18.9151, lng: 72.826 },
    { name: 'Juhu', lat: 19.107, lng: 72.8275 },
    { name: 'Goregaon', lat: 19.1649, lng: 72.8495 },
    { name: 'Malad', lat: 19.1867, lng: 72.8486 },
    { name: 'Borivali', lat: 19.2291, lng: 72.8574 },
    { name: 'Lower Parel', lat: 18.9957, lng: 72.8303 },
    { name: 'Chembur', lat: 19.0548, lng: 72.898 },
    { name: 'Ghatkopar', lat: 19.0857, lng: 72.9084 },
  ],
  Delhi: [
    { name: 'Connaught Place', lat: 28.6318, lng: 77.2194 },
    { name: 'Saket', lat: 28.5212, lng: 77.2022 },
    { name: 'Karol Bagh', lat: 28.653, lng: 77.189 },
    { name: 'Hauz Khas', lat: 28.5498, lng: 77.2078 },
    { name: 'Dwarka', lat: 28.6159, lng: 77.0224 },
    { name: 'Rohini', lat: 28.7063, lng: 77.1088 },
    { name: 'Lajpat Nagar', lat: 28.5661, lng: 77.2433 },
    { name: 'Vasant Kunj', lat: 28.5292, lng: 77.1541 },
    { name: 'Janakpuri', lat: 28.6219, lng: 77.0875 },
    { name: 'Greater Kailash', lat: 28.5419, lng: 77.2385 },
    { name: 'Nehru Place', lat: 28.5493, lng: 77.253 },
    { name: 'Pitampura', lat: 28.7033, lng: 77.1322 },
  ],
  Hyderabad: [
    { name: 'Banjara Hills', lat: 17.4177, lng: 78.4399 },
    { name: 'Jubilee Hills', lat: 17.4308, lng: 78.4103 },
    { name: 'Gachibowli', lat: 17.4436, lng: 78.352 },
    { name: 'HITEC City', lat: 17.449, lng: 78.3831, also: ['hitech city', 'hi tech city'] },
    { name: 'Madhapur', lat: 17.4409, lng: 78.3916 },
    { name: 'Kondapur', lat: 17.4588, lng: 78.3731 },
    { name: 'Kukatpally', lat: 17.4931, lng: 78.4054 },
    { name: 'Secunderabad', lat: 17.4337, lng: 78.5007 },
    { name: 'Ameerpet', lat: 17.4375, lng: 78.4483 },
    { name: 'Begumpet', lat: 17.4462, lng: 78.463 },
    { name: 'Miyapur', lat: 17.4982, lng: 78.3568 },
  ],
  Chennai: [
    { name: 'T Nagar', lat: 13.0369, lng: 80.2318, also: ['thyagaraya nagar', 'thiyagaraya nagar'] },
    { name: 'Anna Nagar', lat: 13.0882, lng: 80.2073 },
    { name: 'Adyar', lat: 13.0064, lng: 80.2578 },
    { name: 'Velachery', lat: 12.9773, lng: 80.2209 },
    { name: 'Mylapore', lat: 13.0316, lng: 80.27 },
    { name: 'Nungambakkam', lat: 13.0621, lng: 80.2405 },
    { name: 'Porur', lat: 13.0325, lng: 80.1583 },
    { name: 'Tambaram', lat: 12.9258, lng: 80.1179 },
    { name: 'Guindy', lat: 13.0087, lng: 80.2126 },
    { name: 'Besant Nagar', lat: 12.9997, lng: 80.2682 },
    { name: 'Thiruvanmiyur', lat: 12.9859, lng: 80.2644 },
  ],
  Pune: [
    { name: 'Koregaon Park', lat: 18.5366, lng: 73.8933 },
    { name: 'Kothrud', lat: 18.5073, lng: 73.8057 },
    { name: 'Hinjawadi', lat: 18.5928, lng: 73.7382, also: ['hinjewadi'] },
    { name: 'Baner', lat: 18.559, lng: 73.7845 },
    { name: 'Aundh', lat: 18.5619, lng: 73.8102 },
    { name: 'Viman Nagar', lat: 18.5704, lng: 73.9133 },
    { name: 'Hadapsar', lat: 18.527, lng: 73.9278 },
    { name: 'Wakad', lat: 18.6022, lng: 73.7644 },
    { name: 'Shivajinagar', lat: 18.5326, lng: 73.8513 },
    { name: 'Kharadi', lat: 18.5513, lng: 73.9417 },
    { name: 'Magarpatta', lat: 18.5112, lng: 73.9274 },
  ],
}

/** " 12 m g road " for "12, M.G. Road": lower case words between single spaces, so only whole words match. */
const words = (text: string): string => ` ${text.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim()} `

/**
 * The area named in an address, or null. Addresses run from the street to the locality, so the name
 * written last wins: "Whitefield Road, Koramangala" is in Koramangala.
 */
export function areaInAddress(address: string, city: SupportedCity): Area | null {
  const haystack = words(address)
  let found: Area | null = null
  let foundAt = -1
  for (const area of AREAS[city]) {
    for (const name of [area.name, ...(area.also ?? [])]) {
      const at = haystack.lastIndexOf(words(name))
      if (at > foundAt) {
        found = area
        foundAt = at
      }
    }
  }
  return found
}
