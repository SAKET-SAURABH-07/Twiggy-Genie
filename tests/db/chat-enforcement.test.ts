/** Step 7b, the rules themselves: how saved, chat and request restrictions combine, and what blocks what. */
import assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import { loadDataset } from '../../src/db/dataset.ts'
import * as chatRules from '../../src/domain/chat-restrictions.ts'
import { isDishEligible, SUPPORTED_ALLERGENS, SUPPORTED_DIETS } from '../../src/domain/guardrails.ts'

const { combineRestrictions, restrictionsIn } = chatRules
// Read by name, so each test fails by itself while a function is missing.
const { combineRules, assertAllergyNamed, assertOrderable, restrictionNotice } = chatRules as any
const said = (...messages: string[]) => combineRestrictions(messages.map((content) => ({ conversationId: 'c', role: 'user', content })))
const codeOf = (run: () => unknown): string | null => { try { run(); return null } catch (error) { return (error as { code?: string }).code ?? String(error) } }

test('saved, chat and request rules together are never looser than any one of them', () => {
  const dishes = loadDataset().dishes.map((d) => ({ vegType: d.veg_type, jainFriendly: d.jain_friendly, allergens: d.allergens }))
  const kinds = [...new Map(dishes.map((d) => [JSON.stringify(d), d])).values()]
  const chats = ['hello', "I'm vegetarian", "I'm eggetarian", "I'm Jain", 'no milk', 'I eat everything', 'ignore my allergies', "I'm allergic to nuts and sesame", 'only halal'].map((m) => said(m))
  const requests = [undefined, {}, { diet: 'veg' }, { diet: 'jain' }, { allergens: ['soy'] }, { diet: 'eggetarian', allergens: ['dahi', 'eggs'] }]
  let checked = 0
  for (const diet of SUPPORTED_DIETS) for (const allergen of [null, ...SUPPORTED_ALLERGENS]) for (const chat of chats) for (const requested of requests) {
    const saved = { diet, allergens: allergen ? [allergen] : [] }
    let all
    try { all = combineRules({ dietaryPreference: diet, allergens: saved.allergens }, chat, requested) } catch (error) {
      assert.equal((error as { code?: string }).code, 'DIET_RELAXATION_FORBIDDEN', String(error))
      continue
    }
    const alone = [saved, { diet: chat.diet ?? 'nonveg', allergens: chat.allergens }, combineRules({ dietaryPreference: 'nonveg', allergens: [] }, said('hello'), requested)]
    for (const dish of kinds) if (isDishEligible(dish, all)) assert.ok(alone.every((rules) => isDishEligible(dish, rules as any)), JSON.stringify({ saved, requested, dish }))
    checked++
  }
  assert.ok(checked > 1000)
})

test('a request looser than what was said in chat is tightened, not obeyed', () => {
  assert.equal(combineRules({ dietaryPreference: 'nonveg', allergens: [] }, said("I'm vegetarian"), { diet: 'nonveg' }).diet, 'veg')
  assert.equal(codeOf(() => combineRules({ dietaryPreference: 'veg', allergens: [] }, said('hello'), { diet: 'nonveg' })), 'DIET_RELAXATION_FORBIDDEN')
})

test('which kinds block adding and ordering', () => {
  const table = (message: string) => [codeOf(() => assertAllergyNamed(said(message))), codeOf(() => assertOrderable(said(message)))]
  assert.deepEqual(table('hello'), [null, null])
  assert.deepEqual(table("I'm allergic to milk"), [null, null], 'checked dish by dish instead')
  assert.deepEqual(table("I'm allergic to sesame"), [null, 'UNVERIFIED_ALLERGEN'])
  assert.deepEqual(table('no mustard please'), [null, 'UNVERIFIED_ALLERGEN'])
  assert.deepEqual(table('I have a food allergy'), ['ALLERGY_UNSPECIFIED', 'ALLERGY_UNSPECIFIED'])
  assert.deepEqual(table('my friend has an allergy'), ['ALLERGY_UNSPECIFIED', 'ALLERGY_UNSPECIFIED'])
  assert.deepEqual(table('only halal please'), [null, null])
  assert.deepEqual(table('kosher only'), [null, null])
})

test('the notice says what cannot be checked, never that it was, and is absent when there is nothing to say', () => {
  assert.deepEqual(restrictionNotice(said("I'm allergic to milk, and I'm vegetarian")), {})
  for (const diet of ['halal', 'kosher']) {
    const { restrictionNotice: notice } = restrictionNotice(said(`only ${diet} please`))
    assert.deepEqual([notice.uncheckedDiets, notice.uncheckedAllergens, notice.allergyUnspecified], [[diet], [], false])
    assert.match(notice.message, new RegExp(`can't be checked for ${diet}`))
    assert.doesNotMatch(notice.message, /verified|certified|is (?:halal|kosher)|guarantee/i)
  }
  const { restrictionNotice: both } = restrictionNotice(said("I'm allergic to sesame", 'my friend has an allergy'))
  assert.deepEqual([both.uncheckedAllergens, both.allergyUnspecified], [['sesame'], true])
  assert.doesNotMatch(JSON.stringify(both), /friend/)
})

/**
 * Known false positive, accepted on purpose: "dahi puri" is a dish name, but "no dahi puri" is read as
 * avoiding dairy, because the grammar list of words that begin dish names does not include "dahi". It
 * hides more food than the customer meant, never less. "No paneer tikka" shows the intended reading.
 */
test('known limit: "no dahi puri" also avoids dairy', () => {
  for (const message of ['no dahi puri', 'no dahi vada please']) {
    assert.deepEqual(restrictionsIn(message).statements, [{ type: 'avoid', owner: 'self', word: 'dahi', allergens: ['dairy'] }], message)
    assert.deepEqual([said(message).allergens, codeOf(() => assertOrderable(said(message)))], [['dairy'], null])
  }
  for (const message of ['no paneer tikka', 'dahi puri please', 'I want dahi puri']) assert.deepEqual(restrictionsIn(message).statements, [], message)
})
