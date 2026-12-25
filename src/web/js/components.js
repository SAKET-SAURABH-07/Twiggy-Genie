import { lampScene } from './brand.js'
import { html } from './dom.js'
import { dishParts, rupees, uncheckedText } from './format.js'

const VEG_LABEL = { veg: 'Vegetarian', egg: 'Contains egg', nonveg: 'Non-vegetarian' }
/** The familiar Indian food mark: green dot for veg, brown triangle for non-veg, amber dot for egg. */
export const foodMark = (vegType) =>
  VEG_LABEL[vegType] ? html`<span class="mark ${vegType}" role="img" aria-label="${VEG_LABEL[vegType]}"></span>` : ''

const line = (paths) => html`<svg class="icon" viewBox="0 0 24 24" aria-hidden="true">${paths}</svg>`
export const icons = {
  explore: line(html`<circle cx="11" cy="11" r="6.5"/><path d="M16 16l4.5 4.5"/>`),
  genie: line(html`<path d="M4.5 14C4.5 11.300 7 10 10.300 10c3 0 4.200 1.800 6.200 1.800 1.600 0 2.500-.8 3.300-2.500h2c.2 4.300-2.300 7.300-6.800 8.300v2.200H8.500v-2.200C6 17 4.5 15.800 4.5 14zM4.600 13C2.300 11.300.8 14 2.300 15.500c.8.8 2 .9 3.100.7M20.700 7.300c-2.200-.8-2.800-3-1.900-5.100 2.100.9 2.900 3 1.900 5.100z"/>`),
  cart: line(html`<path d="M5 8h14l-1.2 12H6.2zM9 8a3 3 0 0 1 6 0"/>`),
  orders: line(html`<path d="M6 3h12v18l-3-2-3 2-3-2-3 2zM9 8h6M9 12h6"/>`),
  check: line(html`<path d="M5 12.5l4.5 4.5L19 7"/>`),
  leaf: html`<svg class="icon leaf-dot" viewBox="-8 -15 16 16" aria-hidden="true"><use href="#tg-sprout"/></svg>`,
  flip: line(html`<path d="M4 9a8 8 0 0 1 14.5-2.5M20 4v4h-4M20 15a8 8 0 0 1-14.5 2.5M4 20v-4h4"/>`),
  minus: line(html`<path d="M6 12h12"/>`),
  speaker: line(html`<path d="M4 10v4h4l5 4V6L8 10zM16 9a4 4 0 0 1 0 6M18.5 6.5a8 8 0 0 1 0 11"/>`),
  mic: line(html`<path d="M12 4a2.5 2.5 0 0 1 2.5 2.5v5a2.5 2.5 0 0 1-5 0v-5A2.5 2.5 0 0 1 12 4zM6 11a6 6 0 0 0 12 0M12 17v3"/>`),
  send: line(html`<path d="M12 19V5M6 11l6-6 6 6"/>`),
  back: line(html`<path d="M14.5 6L8.5 12l6 6"/>`),
  next: line(html`<path d="M9.5 6l6 6-6 6"/>`),
  pin: line(html`<path d="M12 21c4.5-4.7 6.5-8 6.5-11a6.5 6.5 0 0 0-13 0c0 3 2 6.3 6.5 11z"/><circle cx="12" cy="10" r="2.3"/>`),
  clock: line(html`<circle cx="12" cy="12" r="8.5"/><path d="M12 7.5V12l3 2"/>`),
  star: html`<svg class="icon star" viewBox="0 0 24 24" aria-hidden="true"><path d="M12 3.5l2.6 5.5 6 .8-4.4 4.2 1.1 6L12 17.1 6.7 20l1.1-6L3.4 9.8l6-.8z"/></svg>`,
  sliders: line(html`<path d="M4 8h9M19 8h1M4 16h1M11 16h9"/><circle cx="16" cy="8" r="2.5"/><circle cx="8" cy="16" r="2.5"/>`),
  close: line(html`<path d="M6.5 6.5l11 11M17.5 6.5l-11 11"/>`),
  plus: line(html`<path d="M12 5.5v13M5.5 12h13"/>`),
  bin: line(html`<path d="M5 7h14M10 7V4.5h4V7M7 7l.8 13h8.4L17 7"/>`),
  friends: line(html`<circle cx="9" cy="9" r="3.2"/><path d="M3 19.5a6 6 0 0 1 12 0M15.5 6.2a3.2 3.2 0 0 1 0 5.7M17.5 14.5a6 6 0 0 1 3.5 5"/>`),
  // One for each step of an order.
  PLACED: line(html`<path d="M6 3h12v18l-3-2-3 2-3-2-3 2zM9 8h6M9 12h6"/>`),
  ACCEPTED: line(html`<path d="M5 12.5l4.5 4.5L19 7"/>`),
  PREPARING: line(html`<path d="M4 11h16v3a5 5 0 0 1-5 5H9a5 5 0 0 1-5-5zM9 7.5c-1-1.2 1-2 0-3.5M14.5 7.5c-1-1.2 1-2 0-3.5"/>`),
  OUT_FOR_DELIVERY: line(html`<circle cx="6.5" cy="17" r="2.5"/><circle cx="17.5" cy="17" r="2.5"/><path d="M9 17h6l1.5-6H11M14 6h2.2l1.3 8.5M4 11h5v3.5"/>`),
  DELIVERED: line(html`<path d="M4 11.5L12 5l8 6.5M6.5 10v9h11v-9M10 19v-5h4v5"/>`),
  CANCELLED: line(html`<path d="M6.5 6.5l11 11M17.5 6.5l-11 11"/>`),
}
/** Genie's mark: a lamp whose flame is a leaf. The drawing is in index.html. The leaf sways while Genie is working. */
export const mark = (className = '') => html`<span class="lamp-mark ${className}" aria-hidden="true"><svg viewBox="0 0 48 48"><use href="#tg-lamp"/><use class="leaf" href="#tg-leaf"/><circle class="orbit" cx="24" cy="24" r="27" pathLength="100"/></svg></span>`
/** The mark with the name beside it. The name is read out as ordinary text. */
export const logo = () => html`<svg class="wordmark" viewBox="0 -45 325.1 57" aria-hidden="true"><use href="#tg-lamp" y="-44.4"/><use class="leaf" href="#tg-leaf" y="-44.4"/>${[0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10].map((n) => html`<use href="#tg-${n}" x="59"/>`)}<use href="#tg-dot" x="133.8" y="-24.2"/><use href="#tg-dot" x="297.4" y="-24.2"/></svg><span class="sr">Twiggy Genie</span>`

/**
 * The brass plate with its seven bowls. `served` says how many bowls are on the table; the others show as empty places.
 * It is decoration: whatever it means is always written beside it.
 */
export const thali = (served = 7, className = '') => html`<div class="thali ${className}" aria-hidden="true"><img class="plate" src="/photos/thali/plate.webp" alt="" decoding="async">${[1, 2, 3, 4, 5, 6, 7].map((n) =>
  html`<span class="bowl b${n} ${n <= served && 'served'}"><img src="/photos/thali/b${n}.webp" alt="" decoding="async"></span>`)}</div>`

/** Short facts beside each other. Space parts them, so nothing has to stand between them. */
export const facts = (...parts) => html`<span class="meta">${parts.filter(Boolean).map((part) => html`<span>${part}</span>`)}</span>`

export function billLines(items) {
  return items.map((item, i) => {
    const { dish, option } = dishParts(item.name)
    return html`<li data-key="${item.name}-${i}">${foodMark(item.vegType)}<span class="grow">${dish}<small>${option} × ${item.quantity}</small></span><span class="num">${rupees(item.lineTotalPaise)}</span></li>`
  })
}

/** An amount that can change while it is on the page. It is keyed, so a new amount is a new element and shows that it changed. */
export const price = (paise, text = rupees(paise)) => html`<span class="roll" data-number="price" data-key="${paise}">${text}</span>`

/** The paper bill used for the cart, the review and the receipt. */
export function bill({ title, note, items, subtotalPaise, deliveryFeePaise, totalPaise, footer }) {
  return html`<section class="bill" aria-label="${title}">
    <h2>${title}</h2>
    ${note && html`<p class="bill-note">${note}</p>`}
    ${items?.length && html`<ul class="bill-lines">${billLines(items)}</ul>`}
    <dl class="bill-sums">
      <div><dt>Subtotal</dt><dd class="num">${price(subtotalPaise)}</dd></div>
      <div><dt>Delivery</dt><dd class="num">${price(deliveryFeePaise)}</dd></div>
      <div class="bill-total"><dt>Total</dt><dd class="num"><b>${price(totalPaise)}</b></dd></div>
    </dl>
    ${footer}
  </section>`
}

export const cartBill = (cart, title, note, footer) => bill({ ...cart, title, note, footer })

/** A stored order preview uses the server's snapshot names; map them to the shape bill() expects. */
export function previewBill(preview, title, note, footer) {
  const items = preview.snapshot.items.map((item) => ({
    name: item.name, quantity: item.quantity, lineTotalPaise: item.line_total_paise, vegType: item.veg_type,
  }))
  return bill({ ...preview, items, title, note, footer })
}

export const orderItems = (order) =>
  order.items.map((item) => ({ name: item.dishName, quantity: item.quantity, lineTotalPaise: item.lineTotalPaise, vegType: item.vegType }))

/** The number is keyed, so a new quantity is a new element and moves in from the right side, whoever changed it. */
export const stepper = (quantity, label, id = '') => html`<span class="stepper" role="group" aria-label="Quantity of ${label}">
  <button type="button" data-action="less" data-id="${id}" aria-label="One less ${label}">−</button>
  <span class="num" aria-live="polite"><b class="roll" data-number="count" data-key="${quantity}">${quantity}</b></span>
  <button type="button" data-action="more" data-id="${id}" aria-label="One more ${label}">+</button>
</span>`

/** The inside of an Add button: its word, and the tick that takes the word's place for a moment. */
export const addWord = (word = 'Add') => html`<span class="word">${word}</span><svg class="icon tick" viewBox="0 0 24 24" aria-hidden="true"><path d="M5 12.5l4.5 4.5L19 7.5"/></svg>`

export const rating = (value) => html`<span class="rating num" role="img" aria-label="Rated ${value} out of 5">${icons.star}<span aria-hidden="true">${value}</span></span>`

const JOURNEY = ['PLACED', 'ACCEPTED', 'PREPARING', 'OUT_FOR_DELIVERY', 'DELIVERED']
/** Five short bars, filled up to the step the order has reached. */
export const orderBars = (status) => html`<div class="bars" aria-hidden="true">${JOURNEY.map((step, i) => {
  const at = JOURNEY.indexOf(status)
  return html`<i class="${i <= at && 'on'} ${i === at && status !== 'DELIVERED' && 'at'}"></i>`
})}</div>`

/** Nothing here yet: the lamp is lit, with a way forward. */
export const emptyState = (title, text, action) => html`<div class="empty">${lampScene()}<h2>${title}</h2><p>${text}</p><div class="empty-actions">${action}</div></div>`

/** The top of a page that is about you or about the app. */
export const pageHead = (title, text) => html`<div class="page-head"><div><h1>${title}</h1>${text && html`<p class="muted">${text}</p>`}</div>${lampScene()}</div>`

/** Where the customer is between the cart and the door. */
const CHECKOUT = ['Cart', 'Review', 'Track']
export const checkoutSteps = (now) => html`<ol class="steps" aria-label="Checkout steps">${CHECKOUT.map((name, i) => html`<li class="${i < now ? 'done' : i === now ? 'now' : ''}" ${i === now && html`aria-current="step"`}><span aria-hidden="true">${i < now ? icons.check : i + 1}</span>${name}</li>`)}</ol>`

/** Says which allergies or diets told to Genie the labels here cannot answer. */
export function uncheckedNote(notice) {
  const text = uncheckedText(notice)
  return text ? html`<p class="note warn" data-unchecked>${text}</p>` : ''
}
export const errorState = (error) => html`<div class="empty" role="alert">${thali(0)}
  <h2>That didn’t load</h2><p>${error.message}</p><button class="btn secondary" data-action="retry">Try again</button></div>`

export const skeletons = (count, className) => html`<div class="${className}" aria-hidden="true">${Array.from({ length: count }, () => html`<div class="skeleton"></div>`)}</div>`
