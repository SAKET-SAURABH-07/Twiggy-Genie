/** The rules behind Genie's "Add" cards (QA-02) and the labels in a dish chooser (QA-03), without a browser. */
import assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import { loadDataset } from '../../src/db/dataset.ts'

const load = (path: string) => import(new URL(`../../src/web/js/${path}`, import.meta.url).href)
const { offeredDishes } = await load('genie-options.js')
const { dishParts, optionLabels } = await load('format.js')

let next = 0
const dish = (restaurantName: string, name: string, rupees: number, more = {}) =>
  ({ id: `D${++next}`, restaurantName, name, pricePaise: rupees * 100, etaMinutes: 30, spiceLevel: 3, ...more })
const RESULTS = [
  dish('Urban Junction 109', 'Pani Puri (Regular)', 92, { etaMinutes: 23 }),
  dish('Urban Junction 109', 'Pav Bhaji (Regular)', 92),
  dish('Urban Junction 109', 'Pav Bhaji (Large)', 138),
  dish('Dosa Junction 97', 'Chole Bhature', 228),
  dish('Dosa Junction 97', 'Masala Dosa', 150),
  dish('Dosa Junction 97', 'Mysore Masala Dosa', 150),
  dish('Urban Co 37', 'Pav Bhaji (Combo)', 170),
  dish('Urban Co 37', 'Pani Puri', 170),
  dish('Chaat House 49', 'Chole Bhature', 184),
]
const cards = (reply: string, results = RESULTS) => offeredDishes(reply, results).map((d: any) => `${d.name} @ ${d.restaurantName}`)

describe('QA-02: cards for the options a reply writes', () => {
  test('the reply from the QA run gives its three options and no fourth', () => {
    assert.deepEqual(cards('Here are a few more:\n\n1. **Chole Bhature** at Dosa Junction 97 — ₹228 before delivery (total ~₹258), ETA 42 min.\n2. **Pav Bhaji (Combo)** at Urban Co 37 — ₹170 before delivery.\n3. **Pani Puri (Regular)** at Urban Junction 109 — ₹92 before delivery.\n\nWhich one would you like?'),
      ['Chole Bhature @ Dosa Junction 97', 'Pav Bhaji (Combo) @ Urban Co 37', 'Pani Puri (Regular) @ Urban Junction 109'])
  })

  const shapes: Array<[string, string, string[]]> = [
    ['the restaurant on the next line', '1. **Chole Bhature**\n   Dosa Junction 97 · ₹228\n2. **Pav Bhaji (Combo)**\n   Urban Co 37 · ₹170', ['Chole Bhature @ Dosa Junction 97', 'Pav Bhaji (Combo) @ Urban Co 37']],
    ['one restaurant in the heading', 'Urban Junction 109 khula hai. Yeh options hain:\n\n- **Pani Puri** — ₹92 + ₹30 delivery = ₹122\n- **Pav Bhaji (Large)** — ₹138', ['Pani Puri (Regular) @ Urban Junction 109', 'Pav Bhaji (Large) @ Urban Junction 109']],
    ['a heading for each restaurant', '**Urban Junction 109**\n- Pani Puri ₹92\n**Dosa Junction 97**\n- Chole Bhature ₹228', ['Pani Puri (Regular) @ Urban Junction 109', 'Chole Bhature @ Dosa Junction 97']],
    ['one sentence with two offers', 'Try Chole Bhature at Dosa Junction 97 for ₹228, or Pav Bhaji at Urban Co 37 for ₹170.', ['Chole Bhature @ Dosa Junction 97', 'Pav Bhaji (Combo) @ Urban Co 37']],
    ['the restaurant written first', 'Dosa Junction 97 se Chole Bhature ₹228 mein, ya Urban Co 37 se Pav Bhaji ₹170 mein?', ['Chole Bhature @ Dosa Junction 97', 'Pav Bhaji (Combo) @ Urban Co 37']],
    ['one dish at two restaurants', 'Chole Bhature is at Chaat House 49 (₹184) and Dosa Junction 97 (₹228).', ['Chole Bhature @ Chaat House 49', 'Chole Bhature @ Dosa Junction 97']],
    ['two sizes from one restaurant', '- Pav Bhaji (Regular) at Urban Junction 109, ₹92\n- Pav Bhaji (Large) at Urban Junction 109, ₹138', ['Pav Bhaji (Regular) @ Urban Junction 109', 'Pav Bhaji (Large) @ Urban Junction 109']],
    ['two dishes sharing a restaurant', 'Pani Puri (Regular) and Pav Bhaji (Large) at Urban Junction 109 both suit you.', ['Pani Puri (Regular) @ Urban Junction 109', 'Pav Bhaji (Large) @ Urban Junction 109']],
    ['a longer name that contains another', '- Mysore Masala Dosa at Dosa Junction 97, ₹150', ['Mysore Masala Dosa @ Dosa Junction 97']],
  ]
  for (const [name, reply, expected] of shapes) test(`reads ${name}`, () => assert.deepEqual(cards(reply), expected))

  test('shows nothing rather than guess', () => {
    for (const reply of [
      'Nothing fits that. What else do you feel like?',
      'Pav Bhaji is popular. Dosa Junction 97 and Urban Co 37 are open.', // no price or size
      'Pav Bhaji for ₹92?\n\nDosa Junction 97 and Urban Co 37 are open.', // which restaurant?
      '- Pav Bhaji at Dosa Junction 97, ₹170', // that restaurant did not return it
      '- Pav Bhaji at Urban Co 370, ₹170', // another restaurant
      '- Pani Puri at Urban Co 37, ₹92', // the price belongs to another place
      '- Pav Bhaji (Regular) at Urban Co 37, ₹170', // a size that was not returned
    ]) assert.deepEqual(cards(reply), [], reply)
    assert.deepEqual(cards('Chole Bhature at Dosa Junction 97, ₹228', []), [])
  })

  test('tells twin rows apart by what the reply says, and leaves them out when it does not', () => {
    const twins = [dish('Royal Darbar 61', 'Pani Puri (Regular)', 143, { id: 'first', etaMinutes: 44 }), dish('Royal Darbar 61', 'Pani Puri (Regular)', 171, { id: 'second', etaMinutes: 39 })]
    const ids = (reply: string) => offeredDishes(reply, twins).map((d: any) => d.id)
    assert.deepEqual(ids('- Pani Puri (Regular) at Royal Darbar 61, ₹171'), ['second'])
    assert.deepEqual(ids('- Pani Puri (Regular) at Royal Darbar 61, 44 min'), ['first'])
    assert.deepEqual(ids('- Pani Puri (Regular) at Royal Darbar 61'), [])
  })

  test('over random lists from the real menu, cards equal the written options every time', () => {
    const { restaurants, dishes } = loadDataset()
    let seed = 7
    const random = (n: number) => (seed = (seed * 1103515245 + 12345) % 2147483648) % n
    for (let round = 0; round < 400; round++) {
      const places = Array.from({ length: 5 }, () => restaurants[random(restaurants.length)]!)
      const results = dishes.filter((d) => places.some((p) => p.id === d.restaurant_id)).map((d) => ({
        id: d.id, name: d.name, pricePaise: d.price * 100, etaMinutes: d.prep_minutes + 15, spiceLevel: d.spice_level, restaurantName: restaurants.find((r) => r.id === d.restaurant_id)!.name,
      }))
      const written = [...new Map(Array.from({ length: 1 + random(4) }, () => results[random(results.length)]!).map((d) => [d.id, d])).values()]
      const reply = `Some ideas:\n\n${written.map((d, i) => `${i + 1}. **${d.name}** at ${d.restaurantName} — ₹${d.pricePaise / 100} before delivery, spice level ${d.spiceLevel}, ETA ${d.etaMinutes} min`).join('\n')}\n\nWhich one?`
      const facts = (d: any) => [d.name, d.restaurantName, d.pricePaise, d.etaMinutes, d.spiceLevel].join('|')
      const shown = offeredDishes(reply, results).map(facts)
      assert.deepEqual(shown, [...new Set(written.map(facts))], reply)
    }
  })
})

describe('QA-03: option labels', () => {
  const label = (list: any[]) => optionLabels(list.map((o) => ({ spiceLevel: 3, etaMinutes: 40, pricePaise: 10000, rating: '4.0', ...o })))
  test('a size listed once keeps its name; repeated ones get one recorded fact', () => {
    assert.deepEqual(label([{ option: 'Regular' }, { option: 'Large' }]), ['Regular', 'Large'])
    assert.deepEqual(label([{ option: 'Regular', spiceLevel: 0 }, { option: 'Regular', spiceLevel: 1 }]), ['Regular · No spice', 'Regular · Mild'])
    assert.deepEqual(label([{ option: 'Regular', etaMinutes: 44 }, { option: 'Large' }, { option: 'Regular', etaMinutes: 39 }]), ['Regular · 44 min', 'Large', 'Regular · 39 min'])
    assert.deepEqual(label([{ option: 'Combo' }, { option: 'Combo', pricePaise: 14300 }]), ['Combo · ₹100', 'Combo · ₹143'])
  })

  test('every dish on every real menu gets distinct labels, apart from rows that are identical', () => {
    const { dishes } = loadDataset()
    const groups = new Map<string, any[]>()
    for (const d of dishes) {
      const { dish, option } = dishParts(d.name)
      const key = `${d.restaurant_id}|${dish}`
      const row = { option, spiceLevel: d.spice_level, etaMinutes: d.prep_minutes, pricePaise: d.price * 100, rating: String(d.rating) }
      const list = groups.get(key) ?? []
      if (!list.some((o) => JSON.stringify(o) === JSON.stringify(row))) groups.set(key, [...list, row])
    }
    let repeated = 0
    for (const [key, list] of groups) {
      const labels = optionLabels(list)
      assert.equal(new Set(labels).size, labels.length, `${key}: ${labels.join(', ')}`)
      if (new Set(list.map((o) => o.option)).size < list.length) repeated += 1
    }
    assert.ok(repeated > 300, `${repeated} dishes list a size twice`)
  })
})
