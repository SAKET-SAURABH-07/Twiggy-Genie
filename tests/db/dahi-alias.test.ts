/** "Dahi" and "दही" (curd) mean dairy everywhere a restriction is read, and no other food word came along with them. */
import assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import { combineRestrictions, restrictionsIn } from '../../src/domain/chat-restrictions.ts'
import { allergensFor, isDishSafeByAllergens, normalizeSupportedAllergens, resolveRestrictions } from '../../src/domain/guardrails.ts'

const said = (message: string, previousReply: string | null = null) =>
  restrictionsIn(message, previousReply).statements.map((s) => (s.type === 'unspecified' || s.type === 'diet' ? s.type : `${s.type} ${s.owner} ${s.word}=${s.allergens?.join('+') ?? '?'}`))

describe('dahi and दही', () => {
  test('the one lookup knows both, however they are typed', () => {
    for (const word of ['dahi', 'Dahi', ' DAHI ', 'दही', ' दही ']) assert.deepEqual(allergensFor(word), ['dairy'], word)
  })

  test('allergen lists, saved profiles and request filters', () => {
    for (const word of ['dahi', 'दही']) {
      assert.deepEqual(normalizeSupportedAllergens([word, 'milk', 'eggs']), ['dairy', 'egg'])
      assert.deepEqual(resolveRestrictions({ dietaryPreference: 'veg', allergens: [word] }).allergens, ['dairy'])
      const requested = resolveRestrictions({ dietaryPreference: 'veg', allergens: ['soy'] }, { allergens: `${word}, peanuts` })
      assert.deepEqual(requested.allergens, ['dairy', 'peanut', 'soy'])
      assert.equal(isDishSafeByAllergens({ vegType: 'veg', jainFriendly: true, allergens: ['dairy'] }, requested.allergens), false)
    }
  })

  test('what customers say in chat', () => {
    const expected: Record<string, string[]> = {
      'dahi nahi chahiye': ['avoid self dahi=dairy'],
      'no dahi please': ['avoid self dahi=dairy'],
      'bina dahi ke': ['avoid self dahi=dairy'],
      "I'm allergic to dahi": ['allergy self dahi=dairy'],
      'mujhe dahi se allergy hai': ['allergy self dahi=dairy'],
      'mere dost ko dahi se allergy hai': ['allergy other dahi=dairy'],
      'मुझे दही से एलर्जी है': ['allergy self दही=dairy'],
      'दही नहीं चाहिए': ['avoid self दही=dairy'],
    }
    assert.deepEqual(Object.fromEntries(Object.keys(expected).map((m) => [m, said(m)])), expected)
    assert.deepEqual(said('dahi', 'Do you have any allergies?'), ['allergy self dahi=dairy'])
    const chat = combineRestrictions([{ conversationId: 'c', role: 'user', content: "I'm allergic to dahi" }])
    assert.deepEqual([chat.allergens, chat.unsupported], [['dairy'], []])
  })
})

describe('nothing else changed', () => {
  test('asking for dahi, or about it, is not a restriction', () => {
    for (const message of ['dahi chahiye', 'extra dahi please', 'kya isme dahi hai?', 'mujhe dahi se allergy nahi hai', 'दही चाहिए', 'dahi']) assert.deepEqual(said(message), [], message)
  })

  test('other curd words and dish names are still not guessed', () => {
    for (const word of ['yogurt', 'raita', 'lassi', 'chaas', 'dahi puri', 'dahi vada', 'दही भल्ला']) assert.equal(allergensFor(word), null, word)
  })
})
