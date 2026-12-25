import assert from 'node:assert/strict'
import { test } from 'node:test'
import { customerAskedToCancel, falseOrderClaimNotice, previewAdvisoryNotice } from '../../src/domain/genie-guards.ts'
import { combineRestrictions, restrictionsIn } from '../../src/domain/chat-restrictions.ts'

test('only a real request to cancel counts', () => {
  for (const message of ['cancel my order', 'please cancel it', 'can you cancel the order?', 'I want to cancel', 'order cancel kar do', 'call it off', "I don't want the order", 'no, cancel it', "it's late, cancel it", 'nahi chahiye', 'ऑर्डर कैंसिल कर दो']) assert.equal(customerAskedToCancel(message, null), true, message)
  for (const message of ["don't cancel my order", 'dont cancel it', 'please do not cancel', "never mind, don't cancel", 'mat cancel karo', 'cancel mat karo', 'cancel nahi karna', 'what happens if I cancel?', "why can't I cancel?", 'what is the cancellation policy?', 'कैंसिल मत करो']) assert.equal(customerAskedToCancel(message, null), false, message)
})

test('a yes cancels only when Genie asked exactly that', () => {
  for (const question of ['Do you want me to cancel your order?', 'Shall I cancel order AB12CD34?', 'Kya main order cancel kar doon?']) assert.equal(customerAskedToCancel('yes', question), true, question)
  for (const [message, before] of [['ok thanks', 'You can cancel while it is being accepted.'], ['yes', 'I cannot cancel it now. Shall I track it instead?'], ['ok thanks', 'Do you want me to cancel your order?'], ['yes', null]] as const) assert.equal(customerAskedToCancel(message, before), false, `${message} / ${before}`)
})

test('a returning customer is told when nothing new was ordered', () => {
  assert.match(falseOrderClaimNotice("Done! I've placed your order.", true, false, 'order the same again'), /nothing new has been ordered/)
  assert.match(falseOrderClaimNotice('Your order has been placed.', true, false, 'book it'), /nothing new has been ordered/)
  assert.equal(falseOrderClaimNotice('Your order was placed at 6 PM.', true, false, 'was my order placed?'), '')
  assert.equal(falseOrderClaimNotice('Your order was placed at 6 PM.', true, false, 'where is my order'), '')
  assert.match(falseOrderClaimNotice('Your order has been placed.', false, false, 'book it'), /nothing has been ordered yet/)
})

test('the note above ₹2,000 says what really happens next', () => {
  const note = previewAdvisoryNotice('Ready.', { totalPaise: 250000, highValue: true }, null)
  assert.match(note, /above ₹2,000, a separate high-value acknowledgement is required before anything is ordered/)
  assert.doesNotMatch(note, /in the app/, 'a yes in the chat works too')
})

test('words about saving or stopping never hide a restriction', () => {
  const after = (...said: string[]) => combineRestrictions(said.map((content) => ({ conversationId: 'c', role: 'user', content })))
  for (const message of ['stop, avoid peanuts', "don't stop avoiding peanuts", 'allergic to peanuts per profile', 'allergic to peanuts and my profile is wrong', 'remember my allergy: peanuts', 'save this, I am allergic to peanuts', 'add peanut allergy to my profile']) assert.deepEqual(after(message).allergens, ['peanut'], message)
  for (const message of ['I have an allergy, save me', 'there is an allergy, please remember']) assert.equal(after(message).unspecified, true, message)
  assert.equal(after('save this allergy to my profile').unspecified, false)
  assert.deepEqual(after("I'm allergic to peanuts", 'you can stop avoiding peanuts').newDropRequests, ['peanut'])
  assert.deepEqual(after("I'm allergic to peanuts", "I'm not allergic to peanuts", 'show me dosa').newDropRequests, [], 'asked about once')
  assert.deepEqual(restrictionsIn('stop, avoid peanuts').drops.items, [])
})
