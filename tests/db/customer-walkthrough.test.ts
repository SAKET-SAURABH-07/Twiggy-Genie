/** Wordings and false claims found by using the chat as a customer. */
import assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import { falseCancelClaimNotice, withoutClaimsOf, withoutToolNames } from '../../src/domain/claims.ts'
import { loadDataset } from '../../src/db/dataset.ts'
import { amountAgreed, asksForDrink, asksToOrderCart, asksToSeeOrder, heldBack, isClearYes, listsNamesInHindi, orderIntent, replyLanguage, statedLimitPaise, withoutDrinkTalk, withoutDrinkWords, withoutSpiceWords } from '../../src/domain/genie-guards.ts'

describe('a limit, however the rupee is spelt', () => {
  test('is understood', () => {
    for (const words of [
      '300 rupay ke andar', '300 rupaye ke andar', '300 rupya ke andar', '300 rupye tak', '300 rupees ke andar', '300 rs ke andar', '300 ke andar', '₹300 tak',
      '300 se zyada nahi', '₹300 se jyada nahi', '300 रुपये के अंदर', '₹300 तक', '300 रुपए से कम', '३०० रुपये के अंदर',
    ]) assert.equal(statedLimitPaise(`kuch spicy khana hai ${words}`), 30000, words)
  })
  test('is not read into times, distances or counts', () => {
    for (const words of ['7:30 tak', '30 minute ke andar', '30 मिनट के अंदर', '10 km ke andar', '20 log ke liye', '300 rupay wala', '300 se zyada']) assert.equal(statedLimitPaise(`kuch chahiye ${words}`), null, words)
  })
  test('an agreed amount is understood the same way', () => {
    assert.equal(amountAgreed('306 rupay theek hai'), 30600)
    assert.equal(amountAgreed('306 rupay theek nahi hai'), null)
  })
  test('approving an amount in a longer message is agreeing to it', () => {
    for (const message of [
      'Final total ₹306 hai, main is amount ko approve karta hoon.\nKoi aur item add mat karna aur order place bilkul mat karna.',
      '₹306 theek hai. Main apni ₹300 budget limit ko is order ke liye override kar raha hoon. ₹122 wala alternative mat lena. Order place mat karna.',
      'Maine pehle hi ₹306 total approve kiya hai.', 'I approve ₹306', 'I have already approved the total of ₹306.',
    ]) assert.equal(amountAgreed(message), 30600, message)
    for (const message of [
      '₹306 approve nahi karta', 'Main ₹306 approve nahi kar raha', 'Kya ₹306 approve karna hoga?', "I don't approve ₹306", 'If I approve ₹306, what happens?',
      '₹306 theek hai. ₹306 wala mat lena.', '₹306 theek hai. Mat karo.', '₹306 theek hai. ₹300 se zyada mat karna.', '₹122 wala mat lena.',
    ]) assert.equal(amountAgreed(message), null, message)
  })
})

describe('"bilkul mat" holds back the order only', () => {
  const shown = { hasCart: false, hasShown: true, history: [], dishNames: [] }
  test('the dish asked for is still wanted', () => {
    for (const no of ['Order place bilkul mat karna.', 'Order bilkul mat karna.', 'Order bilkul bhi mat karo.', 'Abhi order bilkul nahi karna hai.', 'Place bilkul mat karna.', 'ऑर्डर बिल्कुल मत करना।', 'Absolutely do not place the order.']) {
      assert.equal(heldBack(`Bhel Puri 2 add karo. ${no}`).noOrder, true, no)
      assert.equal(orderIntent(`Bhel Puri 2 add karo. ${no}`, shown), 'order', no)
      assert.equal(isClearYes(no), false, no)
    }
  })
  test('on its own it asks for nothing', () => assert.equal(orderIntent('Order place bilkul mat karna.', { ...shown, hasCart: true }), 'browse'))
  test('refusing the dish still refuses it', () => assert.equal(orderIntent('Bhel Puri bilkul mat add karna', shown), 'browse'))
})

test('asking to see the order again shows it, and is not a yes or a request for food', () => {
  for (const message of ['Show me the order again', 'show my order once more', 'can I see the total again', 'order phir se dikhao', 'bill dobara dikha do']) {
    assert.equal(asksToSeeOrder(message), true, message)
    assert.equal(isClearYes(message), false, message)
  }
  for (const message of ['show me dosas', 'show my orders', 'show my past orders again', 'order the same again', "don't show me the order again"]) assert.equal(asksToSeeOrder(message), false, message)
})

describe('a cancellation that did not happen', () => {
  test('is corrected in the customer’s language', () => {
    for (const claim of ['I cancelled it.', "I've cancelled your order.", 'Your order has been cancelled.', 'Done, cancelled.', 'Aapka order cancel kar diya hai.', 'Order cancel ho gaya.', 'आपका ऑर्डर रद्द कर दिया है।']) {
      assert.notEqual(falseCancelClaimNotice(claim, false, 'English'), '', claim)
      assert.equal(falseCancelClaimNotice(claim, true, 'English'), '', claim)
    }
    assert.match(falseCancelClaimNotice('I cancelled it.', false, 'Hinglish'), /cancel nahi kiya/)
  })
  test('true sentences are left alone', () => {
    for (const fine of ['Your order is not cancelled.', 'It cannot be cancelled now.', 'Do you want it cancelled?', 'If it is cancelled, you pay nothing.', 'Shall I cancel it?', 'Cancelled orders are not charged.', 'Order cancel nahi hua.']) assert.equal(falseCancelClaimNotice(fine, false, 'English'), '', fine)
  })
})

test('turning down another dish by its price leaves the request standing', () => {
  const context = { hasCart: false, hasShown: true, history: [], dishNames: [] }
  assert.equal(orderIntent('₹306 theek hai. Urban Junction 109 ka ₹138 wala Bhel Puri quantity 2 add karo. ₹122 wala alternative mat lena. Order place mat karna.', context), 'order')
  for (const no of ['₹122 wala mat lena.', 'Bhel Puri mat add karo.', 'Bhel Puri dikhao. ₹122 wala mat add karna.']) assert.notEqual(orderIntent(no, context), 'order', no)
})

test('spice words are not part of a dish name', () => {
  for (const [query, name] of [['Hot Bhel Puri', 'Bhel Puri'], ['very hot chole bhature', 'chole bhature'], ['teekha paneer', 'paneer'], ['Bhel Puri', 'Bhel Puri'], ['spicy', 'spicy']] as const) assert.equal(withoutSpiceWords(query), name)
})

test('a short Hinglish instruction is Hinglish', () => {
  for (const message of ['Bhel Puri 4 kar do', 'Masala Dosa Large hata do', 'cart dikhao']) assert.equal(replyLanguage(message), 'Hinglish', message)
  for (const message of ['Show me Bhel Puri', 'What can I do now', 'Order one masala dosa for me']) assert.equal(replyLanguage(message), 'English', message)
})

test('asking to order the cart, and nothing else', () => {
  for (const message of ['order kar do', 'Order kar do please', 'ab order place kar do', 'place my order', 'checkout please', 'ऑर्डर कर दो']) assert.equal(asksToOrderCart(message), true, message)
  for (const message of ['order mat karo', 'order one dosa', 'order kar do lekin 2 dosa', 'order kahan hai', 'cancel my order', 'should I place the order?', 'yes', "don't place the order"]) assert.equal(asksToOrderCart(message), false, message)
})

test('dish names spelt in Hindi letters cannot be checked against the menu', () => {
  assert.equal(listsNamesInHindi('ये विकल्प हैं:\n- बिरयानी एक्सप्रेस 31 — रसमालई (लार्ज), ₹124'), true)
  for (const fine of ['ये विकल्प हैं:\n- **Biryani Express 31** — Rasmalai (Large), ₹124', '- कुल: ₹306\n- डिलीवरी: ₹30', 'आपकी सीमा ₹300 है।']) assert.equal(listsNamesInHindi(fine), false, fine)
})

test('the names of tools never reach the customer', () => {
  assert.equal(withoutToolNames('Order Urban Junction 109 se hai, status PLACED. Naya order nahi hua kyunki maine preview_order call nahi kiya tha. Kya main preview_order karoon?'), 'Order Urban Junction 109 se hai, status PLACED.')
  assert.equal(withoutToolNames('Your cart has one dosa.\n\n- Dosa: ₹272\n- Delivery: ₹30'), 'Your cart has one dosa.\n\n- Dosa: ₹272\n- Delivery: ₹30')
  assert.equal(withoutToolNames('I called add_to_cart.'), '')
})

test('a false "placed" sentence goes, the rest of the reply stays', () => {
  assert.equal(withoutClaimsOf('placed', 'Your order has been placed! It has one dosa.\n\nShall I place this order?'), 'It has one dosa.\n\nShall I place this order?')
  assert.equal(withoutClaimsOf('placed', 'No order has been placed yet.'), 'No order has been placed yet.')
  assert.equal(withoutClaimsOf('placed', 'Order placed!'), '')
})

describe('drinks, which nobody sells', () => {
  test('no dish in the dataset is a drink, so saying so is true', () => {
    assert.deepEqual(loadDataset().dishes.filter((dish) => asksForDrink(dish.name)).map((dish) => dish.name), [])
    assert.deepEqual(loadDataset().restaurants.filter((place) => asksForDrink(place.name)).map((place) => place.name), [])
  })
  test('asking for one is recognised in English, Hinglish and Hindi, and other messages are left alone', () => {
    for (const yes of ['do you have any drinks?', 'I want a cold drink', 'show me coffee', 'lassi under 100', 'kuch peene ko hai?', 'ek chai aur samosa chahiye', 'drinks nahi hai kya?', 'order a masala dosa and a coke', 'mango juice', 'a bottle: water bottle', 'मुझे कुछ पीने को चाहिए', 'एक चाय', 'cold drinks milegi?']) assert.equal(asksForDrink(yes), true, yes)
    for (const no of ['pani puri', 'Chocolate Brownie', 'chicken steak', 'kuch chahiye', "I'm allergic to coffee", 'dosa without chai', "I don't want drinks", 'drinks nahi chahiye', 'milk allergy', 'steamed idli', 'chaat dikhao', 'paneer']) assert.equal(asksForDrink(no), false, no)
  })
  test('the rest of the request and of the reply stays', () => {
    assert.equal(withoutDrinkWords('samosa chai'), 'samosa')
    assert.equal(withoutDrinkWords('cold drink'), '')
    assert.equal(withoutDrinkTalk("I don't see coke among the dishes that fit your diet. I've added a Masala Dosa.\n- Pani Puri, ₹92"), "I've added a Masala Dosa.\n- Pani Puri, ₹92")
  })
})
