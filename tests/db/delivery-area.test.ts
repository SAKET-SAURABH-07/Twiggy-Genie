import assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import { areaInAddress } from '../../src/domain/delivery-areas.ts'
import { CITY_CENTRES, haversineKm, MAX_KM_FROM_CITY_CENTRE, resolveDeliveryOrigin } from '../../src/domain/delivery-eta.ts'

const at = (deliveryAddress: string, lat: number | null = null, lng: number | null = null) => ({ deliveryAddress, deliveryLat: lat, deliveryLng: lng })

describe('delivery point from the typed address', () => {
  test('a known area is found, whatever its punctuation or spelling', () => {
    const cases = [
      ['Flat 4, 100 Feet Road, Indiranagar, 560038', 'Bengaluru', 'Indiranagar'],
      ['12 M.G. Road', 'Bengaluru', 'MG Road'],
      ['3rd cross, J.P. Nagar', 'Bengaluru', 'JP Nagar'],
      ['18, T. Nagar', 'Chennai', 'T Nagar'],
      ['Phase 2, HINJEWADI', 'Pune', 'Hinjawadi'],
      ['Plot 9, Hitech City', 'Hyderabad', 'HITEC City'],
    ] as const
    for (const [address, city, area] of cases) assert.equal(areaInAddress(address, city)?.name, area, address)
  })

  test('the locality written last wins over a road named after somewhere else', () => {
    assert.equal(areaInAddress('44 Whitefield Road, Koramangala', 'Bengaluru')?.name, 'Koramangala')
  })

  test('only whole words and only areas of the saved city count', () => {
    assert.equal(areaInAddress('Sakethnagar colony', 'Delhi'), null)
    assert.equal(areaInAddress('Indiranagar', 'Pune'), null)
    assert.equal(areaInAddress('Eval Address', 'Bengaluru'), null)
  })

  test('a shared location comes first, then the area, then the city centre', () => {
    assert.equal(resolveDeliveryOrigin(at('Indiranagar', 12.93, 77.62), 'Bengaluru').basis, 'customer_location')
    assert.equal(resolveDeliveryOrigin(at('Indiranagar'), 'Bengaluru').basis, 'address_area')
    assert.equal(resolveDeliveryOrigin(at('Somewhere'), 'Bengaluru').basis, 'city_centre')
  })

  test('every listed area is a plausible delivery point for its city', async () => {
    const { AREAS } = await import('../../src/domain/delivery-areas.ts')
    for (const [city, areas] of Object.entries(AREAS)) {
      for (const area of areas) {
        const km = haversineKm(CITY_CENTRES[city as keyof typeof CITY_CENTRES], area)
        assert.ok(km < MAX_KM_FROM_CITY_CENTRE, `${area.name}, ${city}: ${km} km`)
      }
    }
  })
})
