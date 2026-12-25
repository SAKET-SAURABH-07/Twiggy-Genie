/** Answers to "save this allergy to your account, or remember it only for this chat?". The whole message must be the answer. */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { rememberChoice } from '../../src/domain/chat-memory.ts'

const lines = (text: string) => text.split('|')

test('the account, in the ways people say it', () => {
  for (const message of lines("Save to my account|save it|Save it to my account please|yes, save it to my profile|add it to my account|add this to my account data|put it in my profile|remember this allergy in my account|account|my account|account mein save kar do|profile me daal do|ise save kar do|save karo|always|remember it for every order|remember it always|hamesha ke liye|save my allergies|इसे सेव कर दो|अकाउंट में सेव करो")) {
    assert.equal(rememberChoice(message), 'account', message)
  }
})

test('only this chat, in the ways people say it', () => {
  for (const message of lines("Only this chat|only for this chat|just this chat|just for this chat please|for this chat only|this chat|no, only this chat|remember it only for this chat|remember it for this chat|save it only for this chat|just for now|only for today|temporarily|don't save it|no, don't save it|do not save this to my account|sirf is chat ke liye|is chat ke liye|sirf abhi ke liye|save mat karo|nahi, save mat karo|सिर्फ इस चैट के लिए|सिर्फ़ इस चैट के लिए|सेव मत करो")) {
    assert.equal(rememberChoice(message), 'chat', message)
  }
})

test('anything more, or anything else, is not an answer', () => {
  for (const message of lines("yes|no|ok|haan|save it?|save me some money|save it and add a dosa|only this chat and add a dosa|add it|add it to my cart|add peanut chikki|place the order|delete my account|what is in my account|remove it from my account|is this chat saved?|don't save my order|biryani|order now and save it|show me chat|")) {
    assert.equal(rememberChoice(message), null, message)
  }
})

test('a very long message is refused quickly', () => {
  const started = Date.now()
  assert.equal(rememberChoice('yes '.repeat(20_000)), null)
  assert.equal(rememberChoice(`${'only just '.repeat(7)}x`), null)
  assert.ok(Date.now() - started < 200)
})
