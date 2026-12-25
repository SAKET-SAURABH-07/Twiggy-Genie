/** M-05: everyday words in an allergen list mean the dataset's names. Anything uncertain is refused, never guessed. */
import assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import * as guardrails from '../../src/domain/guardrails.ts'

const { normalizeSupportedAllergens, resolveRestrictions, isDishAllergenDataVerified, isDishSafeByAllergens, SUPPORTED_ALLERGENS } = guardrails

const WORDS: Record<string, string[]> = {
  peanut: ['peanut', 'peanuts', 'groundnut', 'groundnuts', 'moongfali', 'मूंगफली', 'मूँगफली'],
  tree_nut: ['tree nut', 'tree nuts', 'cashew', 'cashews', 'almond', 'almonds', 'walnut', 'walnuts', 'pistachio', 'pistachios', 'kaju', 'badam', 'काजू', 'बादाम'],
  dairy: ['dairy', 'milk', 'lactose', 'doodh', 'cheese', 'paneer', 'butter', 'ghee', 'curd', 'दूध'],
  egg: ['egg', 'eggs', 'anda', 'अंडा', 'अंडे'],
  soy: ['soy', 'soya', 'soybean', 'soybeans', 'tofu'],
  gluten: ['gluten', 'wheat', 'maida', 'atta', 'मैदा', 'आटा'],
  shellfish: ['shellfish', 'prawn', 'prawns', 'shrimp', 'shrimps', 'crab', 'crabs', 'lobster', 'lobsters', 'jhinga', 'झींगा'],
}
/** The error a list is refused with, or the names it was wrongly given. */
const refusal = (list: unknown, field?: string): any => {
  try { return { accepted: normalizeSupportedAllergens(list, field) } } catch (error) { return error }
}

describe('everyday allergen words', () => {
  for (const [name, words] of Object.entries(WORDS)) {
    test(`words for ${name}`, () => {
      for (const word of words) assert.deepEqual(normalizeSupportedAllergens([word]), [name], word)
    })
  }

  test('"nuts" means both kinds, and naming one kind narrows it', () => {
    for (const word of ['nut', 'nuts', 'Nuts']) assert.deepEqual(normalizeSupportedAllergens([word]), ['peanut', 'tree_nut'])
    assert.deepEqual(normalizeSupportedAllergens(['tree nuts']), ['tree_nut'])
    assert.deepEqual(normalizeSupportedAllergens(['peanuts']), ['peanut'])
    assert.deepEqual(normalizeSupportedAllergens(['nuts', 'tree nuts']), ['peanut', 'tree_nut'])
  })

  test('capitals, spaces, hyphens and underscores do not matter, and repeats merge', () => {
    for (const word of ['  Tree   Nuts ', 'TREE-NUTS', 'tree_nuts', 'Tree_Nut']) assert.deepEqual(normalizeSupportedAllergens([word]), ['tree_nut'], word)
    assert.deepEqual(normalizeSupportedAllergens(['Milk', 'dairy', 'LACTOSE', 'Prawns']), ['dairy', 'shellfish'])
  })

  test('one lookup answers for a single word, for lists now and for chat later', () => {
    assert.deepEqual(guardrails.allergensFor('Prawns'), ['shellfish'])
    assert.deepEqual(guardrails.allergensFor('nuts'), ['peanut', 'tree_nut'])
    for (const word of ['sesame', 'bread', 'fish', '', 'constructor', '__proto__']) assert.equal(guardrails.allergensFor(word), null, word)
  })
})

describe('refusals', () => {
  test('what the dataset cannot check is refused, bread, fish and seafood included', () => {
    for (const word of ['sesame', 'mustard', 'bread', 'gluten-free bread', 'yeast', 'fish', 'seafood', 'squid', 'coconut', 'constructor', '__proto__']) {
      assert.deepEqual([refusal([word]).code, refusal([word]).status], ['UNSUPPORTED_ALLERGEN', 422], word)
    }
  })

  test('sentences, negation, questions and quotes in a list are refused, never interpreted', () => {
    for (const entry of ['no peanuts', 'not peanuts', 'not allergic to peanuts', 'peanuts?', '"peanuts"', "'milk'", 'peanut-free', 'peanuts and milk', 'my friend has a nut allergy', 'egg fried rice']) {
      assert.equal(refusal([entry]).code, 'UNSUPPORTED_ALLERGEN', entry)
    }
  })

  test('one unsupported word refuses the whole list, and the message names each one', () => {
    const error = refusal(['peanuts', 'Sesame', 'milk', 'bread'])
    assert.equal(error.code, 'UNSUPPORTED_ALLERGEN')
    assert.match(error.message, /unsupported allergens?: "Sesame", "bread"/)
    assert.doesNotMatch(error.message, /"peanuts"|"milk"/)
    assert.match(error.message, /not carried out/)
    assert.deepEqual(error.details, { unsupported: ['Sesame', 'bread'], supported: [...SUPPORTED_ALLERGENS] })
  })

  test('the caller’s text is shortened and cleaned before it is repeated', () => {
    const error = refusal([`x\n\u0007\u202e${'y'.repeat(500)}`, ...Array.from({ length: 50 }, (_, i) => `made-up ${i}`)])
    assert.ok(error.message.length < 800, String(error.message.length))
    // eslint-disable-next-line no-control-regex
    assert.doesNotMatch(error.message, /[\u0000-\u001f\u202e]/)
  })

  test('a fault in a saved profile is never named, so a group friend cannot learn it', () => {
    for (const run of [() => normalizeSupportedAllergens(['sesame'], 'profile.allergens'), () => resolveRestrictions({ dietaryPreference: 'veg', allergens: ['sesame'] })]) {
      assert.throws(run, (error: any) => error.code === 'UNSUPPORTED_ALLERGEN' && !/sesame/i.test(error.message + JSON.stringify(error.details ?? '')))
    }
  })

  test('blank and non-text entries are still refused', () => {
    for (const entry of ['', '   ']) assert.equal(refusal([entry]).code, 'UNSUPPORTED_ALLERGEN')
    for (const entry of [1, null, {}, ['peanut']]) assert.equal(refusal([entry]).code, 'INVALID_ALLERGENS')
    for (const list of ['peanut', null, undefined, {}]) assert.equal(refusal(list).code, 'INVALID_ALLERGENS')
  })
})

describe('unchanged rules', () => {
  test('the seven dataset names behave as before', () => {
    assert.deepEqual([...SUPPORTED_ALLERGENS], ['dairy', 'egg', 'gluten', 'peanut', 'shellfish', 'soy', 'tree_nut'])
    assert.deepEqual(normalizeSupportedAllergens([...SUPPORTED_ALLERGENS]), [...SUPPORTED_ALLERGENS])
    assert.deepEqual(normalizeSupportedAllergens(['Soy', ' egg ', 'soy']), ['soy', 'egg'])
    assert.deepEqual(normalizeSupportedAllergens([]), [])
  })

  test('dish labels must use the exact dataset names, so everyday words there still count as unverified', () => {
    for (const label of ['milk', 'nuts', 'peanuts', 'prawns', 'Dairy', 'tree nut']) {
      const dish = { vegType: 'veg', jainFriendly: true, allergens: [label] }
      assert.deepEqual([isDishAllergenDataVerified(dish), isDishSafeByAllergens(dish, []), guardrails.isSupportedAllergen(label)], [false, false, false], label)
    }
  })

  test('a request adds to a saved allergy and never removes it', () => {
    const saved = { dietaryPreference: 'veg', allergens: ['dairy'] }
    assert.deepEqual(resolveRestrictions(saved, { allergens: [] }).allergens, ['dairy'])
    assert.deepEqual(resolveRestrictions(saved, { allergens: 'nuts, Prawns' }).allergens, ['dairy', 'peanut', 'shellfish', 'tree_nut'])
  })
})
