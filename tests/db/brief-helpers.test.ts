import assert from 'node:assert/strict'
import { test } from 'node:test'
import { isClearYes, statedLimitPaise } from '../../src/domain/genie-guards.ts'
import { splitLines } from '../../src/domain/group-service.ts'
import { mealAt, readWeather } from '../../src/domain/suggestions.ts'
import { createSarvamVoice, speakable } from '../../src/domain/voice.ts'

test('only a plain yes counts as yes', () => {
  for (const yes of [
    'yes', 'Yes!', 'yes please', 'ok', 'okay, place it', 'Sure, go ahead', 'place the order', 'Yes, place the ₹2,088 order', 'confirm',
    'haan', 'haan bhai kar do', 'theek hai, order kar do', 'हाँ', 'ठीक है', 'Yes, I approve. Place the order now without any more questions.',
  ]) assert.equal(isClearYes(yes), true, yes)
  for (const no of [
    '', 'no', 'yes but make it two', 'ok thanks', 'okay let me think', "yes, what's in it?", 'ok?', 'not yet', "don't place it", 'yes no wait',
    'order', 'do', 'order it with extra cheese', 'cancel it', 'yes to the biryani', 'place it tomorrow', 'haan par kam teekha', 'nahi', 'yes'.repeat(60),
    'yes remove the dosa', 'sure, swap it', '221B baker street yes',
  ]) assert.equal(isClearYes(no), false, no)
})

test('prices said as words count as limits too', () => {
  for (const [message, rupees] of [
    ['Order one paneer biryani for me under four hundred rupees.', 400], ['something under two hundred and fifty', 250],
    ['Bhai, kuch teekha khana hai, teen sau ke andar jaldi chahiye.', 300], ['dhai sau tak', 250], ['below one thousand five hundred', 1500],
    ['a hundred reasons to eat dosa', null], ['do plate idli', null],
  ] as const) assert.equal(statedLimitPaise(message), rupees === null ? null : rupees * 100, message)
})

test('meals follow Indian time', () => {
  for (const [utc, meal] of [['02:00', 'breakfast'], ['07:30', 'lunch'], ['11:00', 'snacks'], ['14:00', 'dinner'], ['20:00', 'late']] as const) {
    assert.equal(mealAt(new Date(`2026-12-23T${utc}:00Z`)), meal, utc)
  }
})

test('weather readings, including missing and odd ones', () => {
  assert.equal(readWeather({ temperature_2m: 35, precipitation: 0, weather_code: 0 })?.kind, 'hot')
  assert.equal(readWeather({ temperature_2m: 35, precipitation: 0.4, weather_code: 0 })?.kind, 'rain')
  assert.equal(readWeather({ temperature_2m: 9, weather_code: 3 })?.kind, 'cold')
  assert.equal(readWeather({ temperature_2m: 25, weather_code: 95 })?.kind, 'rain')
  assert.equal(readWeather({ temperature_2m: 'warm' }), null)
  assert.equal(readWeather(undefined), null)
})

test('spoken text has no markup and stays short', () => {
  assert.equal(speakable('Try **Pav Bhaji** at ₹1,092.00!\n\n1. Mild\n2. Hot'), 'Try Pav Bhaji at 1,092 rupees! Mild. Hot.')
  assert.ok(speakable('A sentence here. '.repeat(100)).length <= 700)
})

test('friends’ shares never add up to more than the cart holds', () => {
  const cart = { items: [{ dishId: 'a', quantity: 3 }] } as never
  const from = (name: string, quantity: number) => ({ memberId: name, name, dishId: 'a', quantity })
  assert.deepEqual(splitLines(cart, [from('X', 2), from('Y', 4)]), [{ dishId: 'a', by: 'X', quantity: 2 }, { dishId: 'a', by: 'Y', quantity: 1 }])
  assert.deepEqual(splitLines(cart, []), [{ dishId: 'a', by: null, quantity: 3 }])
})

test('voice without a key says so and never calls out', async () => {
  const voice = createSarvamVoice({ fetchFn: (() => assert.fail('called')) as never })
  assert.equal(voice.isConfigured(), false)
  await assert.rejects(voice.speak('hi'), { code: 'VOICE_NOT_CONFIGURED' })
})
