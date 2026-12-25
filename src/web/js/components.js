import { html } from './dom.js'
import { dishParts, rupees, uncheckedText } from './format.js'

const VEG_LABEL = { veg: 'Vegetarian', egg: 'Contains egg', nonveg: 'Non-vegetarian' }
/** The familiar Indian food mark: green dot for veg, brown triangle for non-veg, amber dot for egg. */
export const foodMark = (vegType) =>
  VEG_LABEL[vegType] ? html`<span class="mark ${vegType}" role="img" aria-label="${VEG_LABEL[vegType]}"></span>` : ''

const line = (paths) => html`<svg class="icon" viewBox="0 0 24 24" aria-hidden="true">${paths}</svg>`
export const icons = {
  explore: line(html`<circle cx="11" cy="11" r="6.5"/><path d="M16 16l4.5 4.5"/>`),
  genie: line(html`<path d="M12 3c3.6 3.4 5.6 6 5.6 9.4A5.6 5.6 0 0 1 12 18a5.6 5.6 0 0 1-5.6-5.6c0-1.7.6-3 1.7-4.2.3 1.5 1 2.3 2 2.7C9.7 8 10.3 5.5 12 3zM7 21.2h10"/>`),
  cart: line(html`<path d="M5 8h14l-1.2 12H6.2zM9 8a3 3 0 0 1 6 0"/>`),
  orders: line(html`<path d="M6 3h12v18l-3-2-3 2-3-2-3 2zM9 8h6M9 12h6"/>`),
  check: line(html`<path d="M5 12.5l4.5 4.5L19 7"/>`),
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
/** Genie's mark: a small lamp flame. It breathes while Genie is working. */
export const flame = (className = '') => html`<span class="flame ${className}" aria-hidden="true"><svg viewBox="0 0 40 40"><path class="flame-out" d="M20 3c7 6.5 11.5 12.3 11.5 19A11.5 11.5 0 0 1 20 33.5 11.5 11.5 0 0 1 8.5 22c0-3.7 1.3-6.5 3.7-9 .6 3 2 4.7 4 5.5C15.5 13 16.7 8 20 3z"/><path class="flame-in" d="M20.5 17c3 3 4.8 5.2 4.8 8a5.3 5.3 0 0 1-10.6 0c0-1.8.7-3.2 1.9-4.4.4 1.2 1 1.9 1.9 2.2-.1-2.2.5-4 2-5.8z"/><path class="flame-base" d="M12 37h16"/></svg></span>`

/**
 * The brass plate with its seven bowls. `served` says how many bowls are on the table; the others show as empty places.
 * It is decoration: whatever it means is always written beside it.
 */
export const thali = (served = 7, className = '') => html`<div class="thali ${className}" aria-hidden="true"><img class="plate" src="/photos/thali/plate.webp" alt="" decoding="async">${[1, 2, 3, 4, 5, 6, 7].map((n) =>
  html`<span class="bowl b${n} ${n <= served && 'served'}"><img src="/photos/thali/b${n}.webp" alt="" decoding="async"></span>`)}</div>`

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

export const rating = (value) => html`<span class="rating num" role="img" aria-label="Rated ${value} out of 5">${icons.star}<span aria-hidden="true">${value}</span></span>`

const JOURNEY = ['PLACED', 'ACCEPTED', 'PREPARING', 'OUT_FOR_DELIVERY', 'DELIVERED']
/** Five short bars, filled up to the step the order has reached. */
export const orderBars = (status) => html`<div class="bars" aria-hidden="true">${JOURNEY.map((step, i) => {
  const at = JOURNEY.indexOf(status)
  return html`<i class="${i <= at && 'on'} ${i === at && status !== 'DELIVERED' && 'at'}"></i>`
})}</div>`

/** An empty place at the table, with a way forward. */
export const emptyState = (title, text, action) => html`<div class="empty">${thali(0)}<h2>${title}</h2><p>${text}</p><div class="empty-actions">${action}</div></div>`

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
