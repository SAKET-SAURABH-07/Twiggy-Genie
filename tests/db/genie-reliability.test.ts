import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { describe, test } from 'node:test'
import {
  previewAdvisoryNotice,
  buildSystemInstructions,
  compactToolOutputForLlm,
  toolCallSignature,
} from '../../src/domain/genie-service.ts'

describe('Genie efficiency and prompt invariants', () => {
  test('toolCallSignature is stable regardless of argument key order', () => {
    assert.equal(
      toolCallSignature('search_restaurants', { city: 'Hyderabad', openNow: true, dishQuery: 'paneer biryani' }),
      toolCallSignature('search_restaurants', { dishQuery: 'paneer biryani', openNow: true, city: 'Hyderabad' }),
    )
    assert.notEqual(
      toolCallSignature('search_restaurants', { city: 'Hyderabad', openNow: true }),
      toolCallSignature('search_restaurants', { city: 'Pune', openNow: true }),
    )
  })

  test('compactToolOutputForLlm preserves every eligible menu item and matching dishes', () => {
    const items = Array.from({ length: 22 }, (_, i) => ({
      id: `D${i}`,
      name: `Dish ${i}`,
      vegType: 'veg',
      jainFriendly: true,
      spiceLevel: 2,
      allergens: [],
      price: '100.00',
      prepMinutes: 20,
      rating: '4.0',
    }))
    const compact = JSON.parse(
      compactToolOutputForLlm(
        'get_menu',
        {
          restaurant: { id: 'R1', name: 'Test', city: 'Pune', cuisine: 'Indian', description: 'desc' },
          items,
        },
        'fallback',
      ),
    )
    // Regression: menus were previously sliced to 15 items, hiding valid dishes from the model.
    assert.equal(compact.items.length, 22)
    assert.equal(compact.totalReturned, 22)

    const searchCompact = JSON.parse(
      compactToolOutputForLlm(
        'search_restaurants',
        {
          restaurants: [
            {
              id: 'R1',
              name: 'Test',
              city: 'Hyderabad',
              cuisine: 'Indian',
              rating: '4.1',
              priceBand: 2,
              openHours: '10:00-23:00',
              isOpen: true,
              etaMinutes: 35,
              description: 'desc',
              matchingDishes: [
                {
                  id: 'D1',
                  name: 'Paneer Biryani',
                  price: '286.00',
                  pricePaise: 28600,
                  vegType: 'veg',
                  jainFriendly: false,
                  spiceLevel: 3,
                  allergens: ['dairy'],
                  prepMinutes: 25,
                },
              ],
            },
          ],
        },
        'fallback',
      ),
    )
    assert.equal(searchCompact.restaurants[0].matchingDishes[0].id, 'D1')
    assert.equal(searchCompact.restaurants[0].matchingDishes[0].price, '286.00')
    assert.equal(searchCompact.restaurants[0].matchingDishes[0].spiceLevel, 3)
    assert.deepEqual(searchCompact.restaurants[0].matchingDishes[0].allergens, ['dairy'])
  })

  test('previewAdvisoryNotice appends missing soft-budget and high-value disclosures without duplicating existing ones', () => {
    const highValueOverBudget = { totalPaise: 231000, highValue: true }
    const notice = previewAdvisoryNotice('Here is your order preview. Please approve in the app.', highValueOverBudget, '400.00')
    assert.match(notice, /total of ₹2310\.00 is above your usual ₹400\.00 budget/)
    assert.match(notice, /above ₹2,000, a separate high-value acknowledgement is required/i)

    // Existing disclosures are respected (model already surfaced both).
    assert.equal(
      previewAdvisoryNotice(
        'Total ₹2,310.00 is above your usual ₹400 budget; a separate high-value acknowledgement is required.',
        highValueOverBudget,
        '400.00',
      ),
      '',
    )

    // No preview, within budget, or non-high-value previews need no advisory.
    assert.equal(previewAdvisoryNotice('hello', null, '400.00'), '')
    assert.equal(previewAdvisoryNotice('Total is fine.', { totalPaise: 30000, highValue: false }, '400.00'), '')
    assert.equal(previewAdvisoryNotice('Total is ready.', { totalPaise: 180000, highValue: false }, '2000.00'), '')
    assert.equal(
      previewAdvisoryNotice('Total is ready.', { totalPaise: 180000, highValue: false }, '400.00'),
      'Note: This total of ₹1800.00 is above your usual ₹400.00 budget.',
    )
  })

  test('system instructions cover soft-budget conflict, high-value approval, dish search, and duplicate calls', () => {
    const text = buildSystemInstructions({
      name: 'Test',
      city: 'Hyderabad',
      deliveryAddress: '10 Test Road',
      dietaryPreference: 'veg',
      allergens: ['peanut'],
      defaultBudget: '400',
    })
    assert.match(text, /soft preference/i)
    assert.match(text, /strictly above ₹2,000/)
    assert.match(text, /separate high-value acknowledgement/i)
    assert.match(text, /dishQuery/)
    assert.match(text, /Never repeat an identical tool call/i)
    assert.match(text, /above your usual ₹400 budget/i)
    assert.match(text, /Never relax, ignore, override, or bypass/i)
    assert.match(text, /do NOT call any tools — reply that you cannot place or approve orders yourself/i)
    assert.match(text, /Call search_restaurants at most TWICE/i)
    assert.match(text, /offer 2-3 concrete alternatives/i)
    assert.match(text, /maxDishPrice <= X − 30/i)
  })

  test('.env.example documents provider selection and every Sarvam setting', () => {
    const example = readFileSync(new URL('../../.env.example', import.meta.url), 'utf8')
    for (const key of [
      'LLM_PROVIDER',
      'SARVAM_API_KEY',
      'SARVAM_MODEL',
      'SARVAM_BASE_URL',
      'SARVAM_TIMEOUT_MS',
      'SARVAM_MAX_TOOL_ITERATIONS',
    ]) {
      assert.match(example, new RegExp(`^#?\\s*${key}=`, 'm'), `Missing ${key} in .env.example`)
    }
  })
})
