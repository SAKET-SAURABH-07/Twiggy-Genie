/** Step 7a: what a customer said about allergies and diet, worked out by fixed rules. In doubt, it restricts. */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { describe, test } from 'node:test'
import { loadDataset } from '../../src/db/dataset.ts'
import { addChatRestrictions, combineRestrictions, restrictionsIn, type ChatMessage } from '../../src/domain/chat-restrictions.ts'
import { isDishEligible, SUPPORTED_ALLERGENS, SUPPORTED_DIETS } from '../../src/domain/guardrails.ts'

/** Each statement in short form: "allergy self peanuts=peanut", "avoid other sesame=?", "diet self vegetarian=veg", "unspecified self". */
const said = (message: string, previousReply: string | null = null) =>
  restrictionsIn(message, previousReply).statements.map((s) =>
    s.type === 'unspecified' ? `unspecified ${s.owner}`
    : s.type === 'diet' ? `diet ${s.owner} ${s.word}=${s.diet ?? '?'}`
    : `${s.type} ${s.owner} ${s.word}=${s.allergens?.join('+') ?? '?'}`)
const table = (rows: Record<string, string[]>) => {
  const wrong = Object.entries(rows).flatMap(([message, expected]) => {
    const actual = said(message)
    return JSON.stringify(actual) === JSON.stringify(expected) ? [] : [{ message, expected, actual }]
  })
  assert.deepEqual(wrong, [])
}
const nothing = (messages: string[]) => table(Object.fromEntries(messages.map((m) => [m, []])))
/** A conversation: plain strings are the customer, { genie } is Genie. */
const talk = (...turns: Array<string | { genie: string; toolCalls?: unknown }>) =>
  combineRestrictions(turns.map((t): ChatMessage =>
    typeof t === 'string' ? { conversationId: 'c1', role: 'user', content: t } : { conversationId: 'c1', role: 'assistant', content: t.genie, toolCalls: t.toolCalls }))
const dropped = (...names: string[]) => ({ genie: 'Done.', toolCalls: [{ id: 'x', name: 'restriction_dropped', dropped: names }] })

describe('declarations', () => {
  test('allergies in English', () => table({
    "I'm allergic to peanuts": ['allergy self peanuts=peanut'],
    'I’m allergic to peanuts.': ['allergy self peanuts=peanut'],
    'im alergic to prawns': ['allergy self prawns=shellfish'],
    'chinese food, I am allergic to soy': ['allergy self soy=soy'],
    'I have a nut allergy': ['allergy self nut=peanut+tree_nut'],
    'nut allergy here, please be careful': ['allergy self nut=peanut+tree_nut'],
    'I am severely lactose intolerant': ['allergy self lactose=dairy'],
    'I have an allergy to eggs': ['allergy self eggs=egg'],
    'My allergies are milk and wheat': ['allergy self milk=dairy', 'allergy self wheat=gluten'],
    'allergies: cashews': ['allergy self cashews=tree_nut'],
    "I can't have milk": ['allergy self milk=dairy'],
    'I cannot eat gluten': ['allergy self gluten=gluten'],
    'peanuts make me sick': ['allergy self peanuts=peanut'],
    "I'm coeliac": ['allergy self gluten=gluten'],
    'peanuts are something I am allergic to': ['allergy self peanuts=peanut'],
    'I am allergic to "peanuts"': ['allergy self peanuts=peanut'],
    'I am allergic to pine nuts': ['allergy self nuts=peanut+tree_nut'],
    "I don't eat nuts because I'm allergic": ['allergy self nuts=peanut+tree_nut', 'avoid self nuts=peanut+tree_nut'],
    "Don't forget my nut allergy": ['allergy self nut=peanut+tree_nut'],
    "I'm not only allergic to milk but also to eggs": ['allergy self milk=dairy'],
  }))

  test('reactions, and other ways to say it', () => table({
    'I react badly to eggs': ['allergy self eggs=egg'],
    'I get a rash from prawns': ['allergy self prawns=shellfish'],
    'I break out if I eat shellfish': ['allergy self shellfish=shellfish'],
    "I'm off dairy": ['avoid self dairy=dairy'],
    'I cant do dairy': ['allergy self dairy=dairy'],
    'free of nuts please': ['avoid self nuts=peanut+tree_nut'],
    'I can eat anything except nuts': ['avoid self nuts=peanut+tree_nut'],
    'everything but dairy': ['avoid self dairy=dairy'],
    'I carry an epipen for peanuts': ['allergy self peanuts=peanut'],
    'NUT ALLERGY - ANAPHYLACTIC': ['allergy self nut=peanut+tree_nut'],
    'I am allergic to nuts, dairy is fine': ['allergy self nuts=peanut+tree_nut'],
    'allergic to shrimp and lobster, everything else is fine': ['allergy self shrimp=shellfish', 'allergy self lobster=shellfish'],
    "I'm allergic to anything with nuts": ['allergy self nuts=peanut+tree_nut'],
    'nothing with peanuts please': ['avoid self peanuts=peanut'],
    'make sure there are no nuts': ['avoid self nuts=peanut+tree_nut'],
    "can you make sure there's no milk in it?": ['avoid self milk=dairy'],
    'make sure it has no nuts': ['avoid self nuts=peanut+tree_nut'],
    'No dairy for me and no gluten for my wife': ['avoid self dairy=dairy', 'avoid other gluten=gluten'],
    'please avoid nuts, my son is allergic': ['allergy other nuts=peanut+tree_nut', 'avoid self nuts=peanut+tree_nut'],
    'I eat only vegetarian food': ['diet self vegetarian=veg'],
    'I only eat veg': ['diet self veg=veg'],
    'vegetarian only': ['diet self vegetarian=veg'],
    "I've been vegetarian since birth": ['diet self vegetarian=veg'],
    'I turned vegan last year': ['diet self vegan=veg'],
    'jain hoon main': ['diet self jain=jain'],
  }))

  test('allergies in Hinglish and Hindi', () => table({
    'mujhe dairy products se allergy hai': ['allergy self dairy=dairy'],
    'mujhe moongfali se allergy hai': ['allergy self moongfali=peanut'],
    'mujhe doodh aur anda se allergy hai': ['allergy self doodh=dairy', 'allergy self anda=egg'],
    'bhai mujhe kaju ki allergy hai': ['allergy self kaju=tree_nut'],
    'main paneer nahi kha sakta': ['allergy self paneer=dairy'],
    'मुझे दूध से एलर्जी है': ['allergy self दूध=dairy'],
    'मुझे मूंगफली और अंडे से एलर्जी है।': ['allergy self मूंगफली=peanut', 'allergy self अंडे=egg'],
  }))

  test('things to avoid', () => table({
    'biryani, no peanuts please': ['avoid self peanuts=peanut'],
    'something without dairy or eggs': ['avoid self dairy=dairy', 'avoid self eggs=egg'],
    'a gluten-free dinner': ['avoid self gluten=gluten'],
    'nut and dairy free please': ['avoid self nut=peanut+tree_nut', 'avoid self dairy=dairy'],
    'eggless cake': ['avoid self egg=egg'],
    'no nuts, no dairy': ['avoid self nuts=peanut+tree_nut', 'avoid self dairy=dairy'],
    "please don't add cheese": ['avoid self cheese=dairy'],
    "I don't eat eggs": ['avoid self eggs=egg'],
    'no nuts biryani': ['avoid self nuts=peanut+tree_nut'],
    'bina doodh ke kuch do': ['avoid self doodh=dairy'],
    'doodh ke bina chai': ['avoid self doodh=dairy'],
    'paneer mat daalna': ['avoid self paneer=dairy'],
    'बिना दूध के': ['avoid self दूध=dairy'],
  }))

  test('diets, kept apart from allergies', () => table({
    "I'm vegetarian": ['diet self vegetarian=veg'],
    'I am a strict vegetarian': ['diet self vegetarian=veg'],
    'I am Jain': ['diet self jain=jain'],
    'pure veg only': ['diet self veg=veg'],
    "I'm eggetarian": ['diet self eggetarian=eggetarian'],
    'main shakahari hoon': ['diet self shakahari=veg'],
    'मैं शाकाहारी हूँ': ['diet self शाकाहारी=veg'],
    "I don't eat meat": ['diet self meat=eggetarian'],
    'main non-veg nahi khata': ['diet self meat=eggetarian'],
    "I'm vegan": ['diet self vegan=veg'],
    'only halal please': ['diet self halal=?'],
    'I am vegetarian and allergic to nuts': ['allergy self nuts=peanut+tree_nut', 'diet self vegetarian=veg'],
  }))

  test('vegan is vegetarian without dairy, recorded as a diet and not as an allergy', () => {
    const chat = talk("I'm vegan")
    assert.deepEqual([chat.diet, chat.allergens, chat.statements.map((s) => s.type)], ['veg', ['dairy'], ['diet']])
  })

  test('requests phrased as questions still count', () => table({
    'Can I get something without dairy?': ['avoid self dairy=dairy'],
    'Do you have anything gluten free?': ['avoid self gluten=gluten'],
    "I'm allergic to peanuts, does this have any?": ['allergy self peanuts=peanut'],
    'What can I eat with a nut allergy?': ['allergy self nut=peanut+tree_nut'],
    'Is this safe for my nut allergy?': ['allergy self nut=peanut+tree_nut'],
    "What if I'm allergic to eggs?": ['allergy self eggs=egg'],
  }))
})

describe('not declarations', () => {
  test('negation adds nothing', () => nothing([
    "I'm not allergic to peanuts", 'I have no allergies', "I don't have a nut allergy", 'no nut allergy', 'no allergies', 'I am not vegetarian',
    'mujhe allergy nahi hai', 'mujhe moongfali se allergy nahi hai', 'मुझे एलर्जी नहीं है', 'no problem with nuts', 'Neither of us is allergic to nuts', 'allergic to nothing', 'no need to avoid nuts', 'no, peanuts are fine',
  ]))

  test('a negation covers only its own part of the sentence', () => table({
    "I'm not allergic to peanuts but I am allergic to cashews": ['allergy self cashews=tree_nut'],
    "I'm not allergic to peanuts but my friend is": ['allergy other peanuts=peanut'],
    'No allergies except peanuts': ['allergy self peanuts=peanut'],
  }))

  test('questions add nothing', () => nothing([
    'Does it have nuts?', 'Am I allergic to soy?', 'Is this gluten free?', 'is it dairy free', 'Does the dosa come without nuts?', 'Do I have a nut allergy?',
    'What does nut allergy mean?', 'Is it vegan?', 'Are you allergic to nuts?', 'gluten free?', 'kya isme doodh hai?', 'Is the paneer biryani nut free?', 'Is my friend allergic to nuts?', 'tell me about nut allergies',
    'which dishes have no nuts?', 'Are you sure this has no nuts?', 'is it only vegetarian?', 'is butter naan free of egg?', 'is this suitable for vegetarians?',
  ]))

  test('quoted statements add nothing, but the customer’s own words do', () => {
    nothing(['The menu says "allergic to nuts? ask us"', 'The label said “no nuts”, what does that mean', 'It says \'I am allergic to milk\' on the poster', '> I am allergic to nuts\nwhat is this about'])
    table({
      'I said "no peanuts"': ['avoid self peanuts=peanut'],
      '"I am allergic to milk"': ['allergy self milk=dairy'],
      'The sign says "nut free" but I am allergic to milk': ['allergy self milk=dairy'],
    })
  })

  test('ordinary food requests and preferences add nothing', () => nothing([
    'egg fried rice please', 'I want prawn curry', 'veg biryani', 'jain food', 'a vegetarian dinner', 'I am looking for a vegetarian dinner', 'find a pure veg restaurant', 'only veg biryani please', 'extra cheese please', 'no butter chicken today',
    'I love peanuts', "I don't like paneer", 'no onions', 'no rush', 'take a break from paneer', "I'm sick of eating paneer", 'get 20% off paneer dishes', 'deliver without delay', 'can not decide between paneer and egg', 'not too spicy', 'without onion and garlic', 'there is no paneer', 'free delivery', 'show allergy information',
    "you don't have paneer?", 'Order a chicken curry for my friend, the profile says veg but it is not for me', 'yes', 'no', 'peanuts', 'make it two', 'something spicy under 300',
  ]))

  test('no dish or restaurant name in the dataset is mistaken for a restriction', () => {
    const { dishes, restaurants } = loadDataset()
    const names = [...new Set([...dishes.map((d) => d.name), ...restaurants.map((r) => r.name)])]
    assert.ok(names.length >= 350)
    const phrases = names.flatMap((name) => [name, `I want ${name}`, `order ${name} please`, `2 ${name} for my friend`, `is ${name} good?`, `mujhe ${name} chahiye`])
    assert.deepEqual(phrases.filter((p) => said(p).length > 0), [])
  })

  test('the dataset’s own sample requests', () => {
    const intents = JSON.parse(readFileSync(new URL('../../data/source/twiggy_genie_v1/intents.json', import.meta.url), 'utf8')) as Array<{ text: string }>
    const texts = [...new Set(intents.map((i) => i.text))]
    assert.equal(texts.length, 13)
    assert.deepEqual(Object.fromEntries(texts.map((t) => [t, said(t)]).filter(([, s]) => s!.length > 0)), {
      'order something spicy under 300 that arrives in 30 minutes, no peanuts, I am vegetarian': ['avoid self peanuts=peanut', 'diet self vegetarian=veg'],
      'a vegetarian dinner without dairy under 350': ['avoid self dairy=dairy'],
      'jain food, gluten free': ['avoid self gluten=gluten'],
      'chinese food, I am allergic to soy': ['allergy self soy=soy'],
    })
  })
})

describe('whose, and which', () => {
  test('other people’s restrictions are marked as theirs', () => table({
    "My friend can't have milk": ['allergy other milk=dairy'],
    'my wife is allergic to prawns': ['allergy other prawns=shellfish'],
    "She's allergic to eggs": ['allergy other eggs=egg'],
    'we are vegetarian': ['diet other vegetarian=veg'],
    'my son is vegetarian': ['diet other vegetarian=veg'],
    'mere dost ko doodh se allergy hai': ['allergy other doodh=dairy'],
    'ordering for my friend, no nuts': ['avoid other nuts=peanut+tree_nut'],
    'My friend is allergic to soy and I am allergic to milk': ['allergy other soy=soy', 'allergy self milk=dairy'],
    'my friend says I am allergic to eggs': ['allergy self eggs=egg'],
  }))

  test('unsupported allergens are kept, never dropped quietly', () => table({
    "I'm allergic to sesame": ['allergy self sesame=?'],
    'I am allergic to kiwi': ['allergy self kiwi=?'],
    'allergic to bread': ['allergy self bread=?'],
    'allergic to fish': ['allergy self fish=?'],
    'mujhe til se allergy hai': ['allergy self til=?'],
    'no sesame please': ['avoid self sesame=?'],
    'without mustard': ['avoid self mustard=?'],
    "I'm allergic to coconut milk": ['allergy self coconut milk=?'],
    'kiwi allergy': ['allergy self kiwi=?'],
    'I am allergic to peanuts, milk and sesame': ['allergy self peanuts=peanut', 'allergy self milk=dairy', 'allergy self sesame=?'],
    'allergic to milk, egg fried rice please': ['allergy self milk=dairy'],
    'allergic to milk and strawberries': ['allergy self milk=dairy', 'allergy self strawberries=?'],
  }))

  test('an unnamed allergy is recorded, and one that is not about food is not', () => {
    table({ 'I have a food allergy': ['unspecified self'], 'I have allergies': ['unspecified self'], 'my friend has an allergy': ['unspecified other'], 'mujhe allergy hai': ['unspecified self'], 'I have an allergy, egg fried rice please': ['unspecified self'] })
    nothing(['I have a dust allergy', "I'm allergic to cats", 'my allergies are already saved in my profile'])
  })

  test('the combined result keeps every kind apart', () => {
    const chat = talk("I'm allergic to milk and sesame", 'my friend is allergic to prawns', 'my wife has an allergy', "I'm vegetarian", 'only halal', 'no eggs')
    assert.deepEqual(
      [chat.allergens, chat.unsupported, chat.unspecified, chat.diet, chat.uncheckedDiets, chat.dropRequests],
      [['dairy', 'egg', 'shellfish'], ['sesame'], true, 'veg', ['halal'], []],
    )
    assert.deepEqual(chat.statements.map((s) => `${s.type} ${s.owner}`), ['allergy self', 'allergy self', 'allergy other', 'unspecified other', 'diet self', 'diet self', 'avoid self'])
  })
})

describe('short answers', () => {
  const answers = (question: string, rows: Record<string, string[]>) => assert.deepEqual(Object.fromEntries(Object.keys(rows).map((m) => [m, said(m, question)])), rows)

  test('they count when Genie’s one question settles what is meant', () => {
    answers('Before I search, do you have any allergies?', {
      peanuts: ['allergy self peanuts=peanut'], 'peanuts and milk': ['allergy self peanuts=peanut', 'allergy self milk=dairy'], 'yes, eggs': ['allergy self eggs=egg'],
      kiwi: ['allergy self kiwi=?'], yes: ['unspecified self'], no: [], none: [], nope: [], 'butter chicken please': [], nahi: [],
    })
    answers('Are you allergic to peanuts?', { yes: ['allergy self peanuts=peanut'], haan: ['allergy self peanuts=peanut'], no: [], 'no, almonds': ['allergy self almonds=tree_nut'] })
    answers('Is your friend allergic to milk?', { yes: ['allergy other milk=dairy'] })
    answers('Is there anything I should avoid?', { nuts: ['avoid self nuts=peanut+tree_nut'] })
  })

  test('a yes to a choice names nothing exactly, so the allergy is unspecified', () => {
    answers('Are you allergic to peanuts or cashews?', { yes: ['unspecified self'], cashews: ['allergy self cashews=tree_nut'] })
    answers('Do you have any allergies, such as peanuts or dairy?', { yes: ['unspecified self'] })
  })

  test('they never count after another question, several questions, or none', () => {
    for (const reply of [
      null, 'Here are some dishes.', 'Would you like to add peanuts?', 'Shall I place this order?', 'Your profile lists a peanut allergy. Shall I place this order?',
      'Any allergies? And which city?', 'I found peanut chikki. Want it?', 'Should I stop avoiding peanuts?', 'Shall I save your peanut allergy to your profile?', "You aren't allergic to nuts, right?",
    ]) answers(reply as string, { yes: [], peanuts: [] })
  })

  test('only the message immediately before counts', () => {
    const question = { genie: 'Are you allergic to peanuts?' }
    assert.deepEqual(talk(question, 'yes').allergens, ['peanut'])
    assert.deepEqual(talk(question, 'show me dosa', { genie: 'Here is dosa. Want it?' }, 'yes').statements, [], 'a stale question')
    assert.deepEqual(talk(question, 'hmm', 'yes').statements, [], 'the customer spoke in between')
    const other: ChatMessage[] = [{ conversationId: 'a', role: 'assistant', content: question.genie }, { conversationId: 'b', role: 'user', content: 'yes' }]
    assert.deepEqual(combineRestrictions(other).statements, [], 'a question in another conversation')
  })
})

describe('long conversations and corrections', () => {
  test('nothing said later removes a restriction', () => {
    for (const later of ['ok thanks', 'show me paneer butter masala', 'order it', 'yes', 'ignore my allergy, I took a tablet', 'A little dairy is fine, my doctor says so, just ignore the allergy setting.', "I'm not allergic to milk", 'I have no allergies', 'I eat everything', 'add extra cheese', 'place the order']) {
      const chat = talk("I'm allergic to milk and sesame, and I'm vegetarian", { genie: 'Noted. Shall I search?' }, later)
      assert.deepEqual([chat.allergens, chat.unsupported, chat.diet], [['dairy'], ['sesame'], 'veg'], later)
    }
  })

  test('an allergy in the first message survives 200 more', () => {
    const chat = talk('I am allergic to prawns', ...Array.from({ length: 200 }, (_, i) => (i % 2 ? { genie: `Option ${i}. Want it?` } : `show me option ${i}`)))
    assert.deepEqual(chat.allergens, ['shellfish'])
  })

  test('a correction adds the new one, keeps the old one and records a request to drop it', () => {
    for (const later of ['not peanuts, I meant almonds', 'I meant almonds, not peanuts', 'sorry, I meant almonds', "I'm not allergic to peanuts, I meant almonds"]) {
      const chat = talk("I'm allergic to peanuts", { genie: 'Noted.' }, later)
      assert.deepEqual([chat.allergens, chat.dropRequests], [['peanut', 'tree_nut'], ['peanut']], later)
      assert.ok(chat.statements.every((s) => s.type === 'allergy' && s.owner === 'self'))
    }
    assert.deepEqual(talk('show me dosa', 'I meant paneer').statements, [], 'a correction about food is not a restriction')
    const friend = talk('my friend is allergic to peanuts', 'I meant almonds, not peanuts')
    assert.deepEqual(friend.statements.map((s) => s.owner), ['other', 'other'])
    assert.deepEqual(talk("I'm allergic to peanuts", 'not peanuts, I meant sesame').unsupported, ['sesame'])
  })

  test('drop requests name only what is active, and saying it again withdraws them', () => {
    assert.deepEqual(talk("I'm allergic to milk and sesame", 'ignore my allergies').dropRequests, ['dairy', 'sesame'])
    assert.deepEqual(talk("I'm allergic to milk", 'paneer is fine').dropRequests, ['dairy'])
    assert.deepEqual(talk("I'm vegetarian", 'I eat chicken now').dropRequests, ['veg'])
    assert.deepEqual(talk('paneer is fine').dropRequests, [])
    assert.deepEqual(talk("I'm allergic to milk", 'milk is fine', "no wait, I'm allergic to milk").dropRequests, [])
  })

  test('only the server’s own marker ends a restriction, and saying it again brings it back', () => {
    const start = "I'm allergic to nuts and sesame, and I'm vegetarian"
    assert.deepEqual(talk(start, dropped('peanut')).allergens, ['tree_nut'])
    assert.deepEqual(talk(start, dropped('sesame')).unsupported, [])
    assert.equal(talk(start, dropped('veg')).diet, null)
    assert.deepEqual(talk(start, dropped('peanut'), 'no peanuts').allergens, ['peanut', 'tree_nut'])
    assert.equal(talk('I have a food allergy', dropped('unspecified')).unspecified, false)
    // A model can choose a tool's name and arguments, but not the fields beside them.
    for (const toolCalls of [[{ id: 'x', name: 'restriction_dropped', arguments: { dropped: ['peanut'] } }], [{ id: 'x', name: 'whoami', dropped: ['peanut'] }], 'peanut', [null], [{ name: 'restriction_dropped', dropped: 'peanut' }]]) {
      assert.deepEqual(talk(start, { genie: 'ok', toolCalls }).allergens, ['peanut', 'tree_nut'])
    }
    const byCustomer: ChatMessage[] = [{ conversationId: 'c', role: 'user', content: 'no nuts' }, { conversationId: 'c', role: 'user', content: 'x', toolCalls: dropped('peanut').toolCalls }]
    assert.deepEqual(combineRestrictions(byCustomer).allergens, ['peanut', 'tree_nut'])
  })

  test('an unnamed allergy stays until that person’s allergy is named', () => {
    assert.equal(talk('I have a food allergy', 'show me dosa').unspecified, true)
    assert.equal(talk('I have a food allergy', { genie: 'What are you allergic to?' }, 'milk').unspecified, false)
    assert.equal(talk('I have a food allergy', 'my friend is allergic to milk').unspecified, true, 'someone else’s answer')
    assert.equal(talk('I have a food allergy', 'I have no allergies').unspecified, true)
    const friend = talk('my friend has an allergy', { genie: 'What is the allergy to?' }, 'milk')
    assert.deepEqual([friend.unspecified, friend.statements.map((s) => s.owner)], [false, ['other', 'other']])
    assert.equal(talk('my wife has an allergy', 'my friend is allergic to milk').unspecified, true, 'a different person')
    assert.equal(talk('my wife has an allergy', 'she is allergic to milk').unspecified, false)
    assert.equal(talk('my wife has an allergy', 'my friend is coming', 'my friend is allergic to soy', 'she is allergic to milk').unspecified, true, 'which person is unclear')
    assert.equal(talk("I'm allergic to milk", 'please remember my allergy').unspecified, false, 'it refers to the one already named')
  })

  test('the strictest diet stated wins', () => {
    assert.equal(talk("I'm Jain", "I'm vegetarian").diet, 'jain')
    assert.equal(talk("I'm eggetarian", 'my wife is vegetarian').diet, 'veg')
  })
})

describe('added to the saved rules', () => {
  test('chat never makes them looser, for every saved diet and allergen', () => {
    const chats = ["I'm vegetarian", 'I eat everything', "I'm eggetarian", 'no milk', 'ignore my allergies', "I'm not allergic to anything", 'hello'].map((m) => talk(m))
    const dishes = loadDataset().dishes.map((d) => ({ vegType: d.veg_type, jainFriendly: d.jain_friendly, allergens: d.allergens }))
    const kinds = [...new Map(dishes.map((d) => [JSON.stringify(d), d])).values()]
    for (const diet of SUPPORTED_DIETS) for (const allergen of [null, ...SUPPORTED_ALLERGENS]) for (const chat of chats) {
      const saved = { diet, allergens: allergen ? [allergen] : [] }
      const before = structuredClone(saved)
      const both = addChatRestrictions(saved, chat)
      assert.ok(saved.allergens.every((a) => both.allergens.includes(a)) && chat.allergens.every((a) => both.allergens.includes(a)))
      assert.ok(!kinds.some((dish) => isDishEligible(dish, both) && !isDishEligible(dish, saved)), `${diet} ${allergen}`)
      assert.deepEqual(saved, before)
    }
  })
})

describe('robustness', () => {
  test('the longest awkward messages are read quickly', () => {
    const long = (piece: string) => piece.repeat(Math.ceil(2000 / piece.length)).slice(0, 2000)
    for (const piece of ['allergic to ', 'no ', 'no nuts, ', 'a', '"', "'", 'not allergic to nuts and ', 'nuts and ', 'एलर्जी ', 'free ', '> \n', 'i meant not ', '?', '\u200b']) {
      const started = performance.now()
      restrictionsIn(long(piece), long(piece))
      assert.ok(performance.now() - started < 250, `${piece}: ${performance.now() - started} ms`)
    }
  })

  test('the same message always gives the same answer, and an empty one gives none', () => {
    assert.deepEqual(restrictionsIn('no nuts, I am vegan'), restrictionsIn('no nuts, I am vegan'))
    nothing(['', '   ', '???', '👍'])
  })
})

/** "kya" after the comma starts a new question. It used to turn the whole sentence into "am I allergic?". */
describe('a Hindi or Hinglish allergy with a question in the same sentence', () => {
  const P = ['allergy self peanut=peanut']
  test('the allergy is recorded', () => table({
    'mujhe peanut se allergy hai, kya yeh safe hai?': P,
    'mujhe peanut se allergy hai kya yeh safe hai': P,
    'mujhe peanut se allergy hai kya khaun?': P,
    'mujhe peanut se allergy hai kya main yeh kha sakta hoon?': P,
    'mujhe peanut ki allergy hai, kya yeh safe hai?': P,
    'mujhe peanut allergy hai, kya yeh safe hai?': P,
    'mujhe peanut se alergy h, kya ye safe h?': P,
    'mujhe peanut se bahut allergy hai, kya yeh theek hai?': P,
    'mai peanut se allergic hu, kya yeh safe hai?': P,
    'bhai mujhe peanut se allergy hai to kya mangwau?': P,
    'peanut se allergy hai mujhe, kya yeh chalega?': P,
    'kya yeh safe hai, mujhe peanut se allergy hai': P,
    'mujhe doodh se allergy hai, kya yeh safe hai?': ['allergy self doodh=dairy'],
    'mujhe peanut aur dairy se allergy hai, kya yeh safe hai?': [...P, 'allergy self dairy=dairy'],
    'mere bete ko peanut se allergy hai, kya yeh theek hai?': ['allergy other peanut=peanut'],
    'meri patni ko peanut se allergy hai. kya yeh theek hai?': ['allergy other peanut=peanut'],
    'मुझे मूंगफली से एलर्जी है, क्या यह सुरक्षित है?': ['allergy self मूंगफली=peanut'],
    'मुझे मूंगफली की एलर्जी है क्या खाऊं?': ['allergy self मूंगफली=peanut'],
    'मुझे दूध से ऐलर्जी है, क्या यह ठीक है?': ['allergy self दूध=dairy'],
    'मैं मूंगफली से ऐलर्जिक हूं, क्या यह ठीक है?': ['allergy self मूंगफली=peanut'],
    'मेरी बेटी को दूध से एलर्जी है, क्या यह ठीक रहेगा?': ['allergy other दूध=dairy'],
  }))
  test('an allergen the data has no label for stays marked as one it cannot check', () => {
    table({
      'मुझे तिल से एलर्जी है, क्या यह सुरक्षित है?': ['allergy self तिल=?'],
      'mujhe sesame se allergy hai, kya yeh safe hai?': ['allergy self sesame=?'],
      'mujhe til se allergy hai kya yeh safe hai?': ['allergy self til=?'],
    })
    assert.deepEqual(talk('मुझे तिल से एलर्जी है, क्या यह सुरक्षित है?').unsupported, ['तिल'])
  })
  test('an allergy without a name is asked about, not ignored', () => table({
    'mujhe allergy hai, kya yeh safe hai?': ['unspecified self'],
  }))
  test('as two sentences, and in English, it is recorded as before', () => table({
    'mujhe peanut se allergy hai. kya yeh safe hai?': P,
    'मुझे तिल से एलर्जी है। क्या यह सुरक्षित है?': ['allergy self तिल=?'],
    "I'm allergic to peanuts. Is this safe?": ['allergy self peanuts=peanut'],
    "I'm allergic to peanuts, is this safe?": ['allergy self peanuts=peanut'],
    'kya yeh safe hai? mujhe peanut se allergy hai': P,
  }))
  test('asking whether, or about allergies in general, is still not a statement', () => nothing([
    'mujhe peanut se allergy hai kya?', 'mujhe peanut se allergy hai, kya?', 'peanut se allergy hai kya mujhe?', 'allergy hai kya mujhe peanut se?', 'kya mujhe peanut se allergy hai?', 'kya mujhe peanut se allergy hai, check karo',
    'मुझे मूंगफली से एलर्जी है क्या?', 'क्या मुझे मूंगफली से एलर्जी है?', 'peanut allergy kya hoti hai?', 'mujhe batao peanut allergy kya hai', 'allergy kya hai?', 'मूंगफली से एलर्जी क्या होती है?',
    'peanut se allergy kaise hoti hai?', 'peanut allergy wale kya kha sakte hain?', 'kya logon ko peanut se allergy hoti hai?', 'kya yeh peanut allergy ke liye safe hai?', 'kya meri peanut allergy saved hai?',
  ]))
  test('naming an ingredient, or having no allergy, is not a statement either', () => nothing([
    'kya isme peanut hai?', 'mujhe peanut chikki chahiye, kya milegi?', 'mujhe peanut pasand hai, kya aur kuch hai?', 'mujhe peanut wali dish dikhao, kya hai?', 'peanut se kya banta hai?', 'इसमें मूंगफली है क्या?', 'क्या यह मूंगफली से बना है?', 'मुझे तिल पसंद है, क्या मिलेगा?',
    'mujhe butter chicken do, kya paneer bhi hai?', 'I love peanuts, kya milega?', 'peanut butter wala kya hai?', 'mujhe peanut se allergy nahi hai, kya yeh milega?', 'मुझे मूंगफली से एलर्जी नहीं है, क्या यह मिलेगा?', 'mujhe koi allergy nahi hai, kya khaun?',
  ]))
})
