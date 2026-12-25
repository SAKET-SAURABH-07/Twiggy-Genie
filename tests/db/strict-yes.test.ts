/** H-01: a reply that asks for anything beyond the prepared order must never count as a plain yes. */
import assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import { isClearYes } from '../../src/domain/genie-guards.ts'

const accepts = (messages: string[], totalPaise?: number) => {
  for (const message of messages) assert.equal(isClearYes(message, totalPaise), true, `should be a yes: ${message}`)
}
const rejects = (messages: string[], totalPaise?: number) => {
  assert.deepEqual(messages.filter((message) => isClearYes(message, totalPaise)), [], 'these must not count as a yes')
}

describe('strict yes', () => {
  test('ordinary approvals still work, including what the app’s own buttons send', () => {
    accepts([
      'Yes, place it', 'yes, I am sure', 'Yes, please place it', 'Yes, please place the order',
      'yes please do', 'yes, do it', 'go ahead', 'Ok - place it now!', 'yes, go ahead and place the order', 'YES', 'yes.', 'looks good, place the order',
      'haan kar do', 'haan ji', 'haan, bhej do', 'theek hai', 'ok bhai order kar do', 'yes, place this large order', 'yes, high value order fine', 'yes, high value', 'yes, place an order', 'yes, total fine',
      'yes, place it without asking', 'जी हाँ', 'ऑर्डर कर दो',
    ])
  })

  test('a thumbs up, tick or folded hands beside a yes is harmless, but is not a yes by itself', () => {
    accepts(['yes 👍', '👍🏽 yes', 'ok ✅', 'haan 🙏', 'Yes, place it ✅'])
    rejects(['👍', '✅', '🙏'])
  })

  test('quantities and extra numbers', () => {
    rejects(['yes 2', 'yes, 2', 'ok 3', 'yes for 2', 'yes order 3', 'ok 10', 'yes -1', 'yes +1', 'yes x2', 'yes 1 2', 'yes ２', 'yes 2088', 'haan do', 'ok do', 'haan order do'])
  })

  test('requests for more items', () => {
    rejects([
      'yes 2 more please', 'ok order 2 more', 'yes, and 1 more', 'yes more', 'yes any more', 'yes order more', 'yes both', 'yes all', 'yes everything',
      'ok same', 'yes a large', 'yes, large', 'yes and', 'yes and a lassi', 'yes with extra cheese',
    ])
  })

  test('negation and things left out', () => {
    rejects([
      'ok without any', 'yes without', 'yes without onion', 'yes no', 'yes no nuts', 'yes not now', "yes, don't", 'ok dont place it', 'ok nahi', 'haan mat karo',
      'ok नहीं', 'yes नहीं', 'haan मत करो', 'ok ना',
    ])
  })

  test('unknown symbols and scripts are never ignored', () => {
    rejects(['yes ❌', 'yes 🚫', 'yes 👎', 'ok ✋', 'yes 😡', 'yes 2️⃣', 'yes não', 'yes нет', 'ok 不', 'yes لا', 'yes %', 'yes / no', 'yes = no', 'yes\u200b2'])
  })

  test('an amount counts only as rupees, and must be the prepared total', () => {
    const total = 208_800
    const right = ['Yes, place the ₹2,088 order', 'yes, ₹2088', 'yes, ₹ 2,088.00', 'ok, rs 2088', 'ok, Rs. 2,088', 'yes, 2088 rupees', 'yes for ₹2,088', 'yes ₹2088/-', 'yes']
    accepts(right, total)
    rejects(right.filter((m) => m !== 'yes'), 37_300)
    rejects([
      'yes, ₹2,000', 'yes, ₹2,088.50', 'yes, ₹288', 'yes, ₹20,88', 'yes, ₹2,0888', 'yes, 2 rupees', 'yes, ₹2,088 2', 'yes, ₹2,088 x2', 'yes, ₹300 ₹2,088',
      'yes, ₹2,088 more', 'yes 2088', 'yes, ₹0', 'yes, ₹-2088', 'yes, ₹99999999999999999999',
    ], total)
  })
})
