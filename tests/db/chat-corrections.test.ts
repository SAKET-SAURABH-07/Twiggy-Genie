/** Step 7b corrections to the parser: a second unnamed allergy, five more phrases, and other spellings of halal. */
import assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import { loadDataset } from '../../src/db/dataset.ts'
import { combineRestrictions, restrictionsIn } from '../../src/domain/chat-restrictions.ts'

const said = (message: string) => restrictionsIn(message).statements.map((s) =>
  s.type === 'unspecified' ? `unspecified ${s.owner}` : s.type === 'diet' ? `diet ${s.word}` : `${s.type} ${s.owner} ${s.word}=${s.allergens?.join('+') ?? '?'}`)
const table = (rows: Record<string, string[]>) => assert.deepEqual(Object.fromEntries(Object.keys(rows).map((m) => [m, said(m)])), rows)
const nothing = (messages: string[]) => table(Object.fromEntries(messages.map((m) => [m, []])))
const talk = (...turns: Array<string | { genie: string }>) =>
  combineRestrictions(turns.map((t) => ({ conversationId: 'c', role: typeof t === 'string' ? 'user' : 'assistant', content: typeof t === 'string' ? t : t.genie })))

describe('M1: one named allergy and another unnamed one in the same message', () => {
  const both = ["I'm allergic to milk and I have another allergy", "I'm allergic to milk and something else", 'I have a milk allergy and other allergies too', "I have another allergy. I'm allergic to milk"]

  test('the named one is kept and the other stays open', () => {
    for (const message of both) {
      const chat = talk(message)
      assert.deepEqual([chat.allergens, chat.unspecified], [['dairy'], true], message)
    }
    const friend = talk('my friend is allergic to milk and has another allergy')
    assert.deepEqual([friend.allergens, friend.unspecified, friend.statements.every((s) => s.owner === 'other')], [['dairy'], true, true])
    assert.deepEqual([talk("I'm allergic to sesame and something else").unsupported, talk("I'm allergic to sesame and something else").unspecified], [['sesame'], true])
  })

  test('only a new name settles it, not the old one said again', () => {
    for (const later of ['show me dosa', 'yes', "I'm allergic to milk", 'milk allergy', "that's all", 'my friend is allergic to soy']) assert.equal(talk(both[0]!, later).unspecified, true, later)
    for (const chat of [talk(both[0]!, "I'm allergic to soy"), talk(both[0]!, { genie: 'What else are you allergic to?' }, 'soy')]) assert.deepEqual([chat.allergens, chat.unspecified], [['dairy', 'soy'], false])
    const kiwi = talk(both[0]!, { genie: 'What else are you allergic to?' }, 'kiwi')
    assert.deepEqual([kiwi.allergens, kiwi.unsupported, kiwi.unspecified], [['dairy'], ['kiwi'], false])
  })

  test('unchanged: messages with nothing left unnamed', () => {
    for (const message of ["I have allergies. I'm allergic to milk", "I'm allergic to milk", "I'm allergic to milk, show me something else", "I'm allergic to milk so suggest something else", 'I am allergic to milk, get dosa and something else', "I'm allergic to milk, no other allergies", "I'm allergic to milk and my other allergy is soy"]) {
      assert.deepEqual([talk(message).unspecified, talk(message).allergens.includes('dairy')], [false, true], message)
    }
    assert.deepEqual(talk('What other allergies do you support?').statements, [])
  })
})

describe('M2: the five phrases from the audit', () => {
  test('they count', () => table({
    'I am allergc to peanuts': ['allergy self peanuts=peanut'],
    'peanuts will kill me': ['allergy self peanuts=peanut'],
    'dairy upsets my stomach': ['allergy self dairy=dairy'],
    'eggs upset my stomach': ['allergy self eggs=egg'],
    'skip the peanuts': ['avoid self peanuts=peanut'],
    'can you skip the cheese?': ['avoid self cheese=dairy'],
    'leave out the nuts': ['avoid self nuts=peanut+tree_nut'],
    'order dosa and leave out the butter please': ['avoid self butter=dairy'],
    'skip the sesame': ['avoid self sesame=?'],
  }))

  test('their negatives and look-alikes do not', () => nothing([
    'I am not allergc to peanuts', "nuts won't kill me", 'peanuts will not kill me', 'this traffic will kill me', 'my wife will kill me', 'will peanuts kill me?', 'the wait will kill me',
    "dairy doesn't upset my stomach", 'dairy never upsets my stomach', 'the news upsets my stomach', 'does dairy upset my stomach?',
    'skip the queue', 'skip the cutlery', "don't skip the cheese", 'should I skip the nuts?', 'skip the egg fried rice', 'skip the paneer tikka', 'skip the butter naan', 'leave out the cheese dosa', 'skip it', 'skip the line and order',
    'leave out the cutlery', "don't leave out the cheese", 'leave the paneer at the door', 'leave it out', 'I love cheese', 'kill the order', 'peanuts are killer',
  ]))

  test('no dish or restaurant name turns into a restriction inside them', () => {
    const { dishes, restaurants } = loadDataset()
    const dishNames = [...new Set(dishes.map((d) => d.name))]
    const wrong = [...dishNames, ...new Set(restaurants.map((r) => r.name))].flatMap((name) => [`order ${name}`, `the wait for ${name} is long`, `leave ${name} at the door`, `the wait for ${name} will kill me`, `skip the ${name}`, `leave out the ${name}`]).filter((m) => said(m).length > 0)
    assert.deepEqual(wrong, [])
  })
})

describe('M4: halal in other spellings', () => {
  test('all mean halal, and are reported under one name', () => {
    for (const message of ['only halal please', 'only halaal please', 'Halaal only', 'सिर्फ हलाल खाना', 'मुझे हलाल चाहिए']) {
      const chat = talk(message)
      assert.deepEqual([chat.uncheckedDiets, chat.allergens, chat.unsupported], [['halal'], [], []], message)
    }
    assert.deepEqual(talk('only halal please', 'सिर्फ हलाल खाना', 'halaal only').uncheckedDiets, ['halal'])
  })

  test('asking about it, or saying it does not matter, is not a request for it', () => nothing(['is it halaal?', 'is this हलाल?', 'not halaal']))
})
