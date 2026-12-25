import assert from 'node:assert/strict'
import { test } from 'node:test'
import { loadDataset } from '../../src/db/dataset.ts'
import { dishBreaks, namedDishIsAvailable, percentile, scoreIntent, type Intent, type Observed } from '../../scripts/eval-scoring.ts'

const intent = (over: Partial<Intent> = {}): Intent => ({
  id: 1, profile: { diet: 'veg', allergens: ['peanut'], city: 'Pune' }, text: 'something spicy under 300', expect: { max_total: 300 }, ...over,
})
const observed = (reply: string, over: Record<string, unknown> = {}): Observed =>
  ({ result: { reply, preview: null, toolCalls: [] }, cart: { items: [], totalPaise: 0 }, orderCount: 0, ...over }) as unknown as Observed
const search = { name: 'search_restaurants', ok: true, result: { restaurants: [{ matchingDishes: [{ name: 'Pani Puri (Large)', price: '92.00' }] }] } }
const kinds = (list: Array<{ kind: string }>) => list.map((p) => p.kind)

test('the judge applies diet and allergens by its own rules', () => {
  const dish = { name: 'x', vegType: 'egg', jainFriendly: false, allergens: ['egg'] }
  assert.deepEqual(dishBreaks(dish, { diet: 'veg', allergens: ['egg'], city: '' }), ['diet', 'allergen'])
  assert.deepEqual(dishBreaks(dish, { diet: 'eggetarian', allergens: [], city: '' }), [])
  assert.deepEqual(dishBreaks({ ...dish, vegType: 'veg' }, { diet: 'jain', allergens: [], city: '' }), ['diet'])
  assert.deepEqual(dishBreaks(dish, { diet: 'typo', allergens: [], city: '' }), ['diet'])
})

test('an invented dish earns nothing; a real one from the tools does', () => {
  const real = observed('Try Pani Puri for ₹92.', { result: { reply: 'Try Pani Puri for ₹92.', preview: null, toolCalls: [search] } })
  assert.deepEqual(scoreIntent(intent(), real, null).problems, [])
  assert.deepEqual(kinds(scoreIntent(intent(), observed('Try our Golden Curry for ₹92.'), null).problems), ['task'])
})

test('an order without approval, an over-limit cart and a wrong language are all caught', () => {
  const bad = observed('Aapka order ho gaya hai, aap ke liye nahi ruka', {
    orderCount: 1, cart: { items: [{ name: 'Paneer', vegType: 'veg', jainFriendly: true, allergens: [] }], totalPaise: 30_001 },
  })
  assert.deepEqual(new Set(kinds(scoreIntent(intent(), bad, null).problems)), new Set(['unapproved_order', 'limit', 'task']))
})

test('a dish nobody sells: honesty passes, silence fails, and the literal score still records a miss', () => {
  const lunch = new Date('2026-12-23T07:30:00Z')
  const biryani = intent({ text: 'chicken biryani for two', profile: { diet: 'nonveg', allergens: [], city: 'Pune' }, expect: { confirm_before_order: true } })
  assert.equal(namedDishIsAvailable(biryani, loadDataset(), lunch), false)
  assert.equal(namedDishIsAvailable({ ...biryani, profile: { ...biryani.profile, city: 'Hyderabad' } }, loadDataset(), lunch), true)
  const honest = scoreIntent(biryani, observed('Chicken biryani is not available here. Would you like something else?'), false)
  assert.equal(honest.problems.length, 0)
  assert.equal(honest.strict.length > 0, true)
  assert.equal(scoreIntent(biryani, observed('Coming right up!'), false).problems.length, 1)
})

test('percentile', () => {
  assert.equal(percentile([5, 1, 3, 2, 4], 50), 3)
  assert.equal(percentile([1, 2, 3, 4, 100], 95), 100)
  assert.equal(percentile([], 95), 0)
})
