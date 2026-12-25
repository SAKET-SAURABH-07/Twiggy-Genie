import { html } from './dom.js'
import { dishParts, rupees, uncheckedText } from './format.js'

const VEG_LABEL = { veg: 'Vegetarian', egg: 'Contains egg', nonveg: 'Non-vegetarian' }
/** The familiar Indian food mark: green dot for veg, brown triangle for non-veg, amber dot for egg. */
export const foodMark = (vegType) =>
  VEG_LABEL[vegType] ? html`<span class="mark ${vegType}" role="img" aria-label="${VEG_LABEL[vegType]}"></span>` : ''

const line = (paths) => html`<svg class="icon" viewBox="0 0 24 24" aria-hidden="true">${paths}</svg>`
export const icons = {
  explore: line(html`<path d="M4 11h16M6 11a6 6 0 0 1 12 0M3 15h18M7 19h10"/>`),
  genie: line(html`<path d="M4 5h16v11H11l-5 4v-4H4z"/>`),
  cart: line(html`<path d="M5 8h14l-1.2 12H6.2zM9 8a3 3 0 0 1 6 0"/>`),
  orders: line(html`<path d="M6 3h12v18l-3-2-3 2-3-2-3 2zM9 8h6M9 12h6"/>`),
  check: line(html`<path d="M5 12l5 5 9-10"/>`),
  speaker: line(html`<path d="M4 10v4h4l5 4V6L8 10zM16 9a4 4 0 0 1 0 6M18.5 6.5a8 8 0 0 1 0 11"/>`),
  alert: line(html`<path d="M12 8v5M12 16.5v.5M12 3l9 17H3z"/>`),
  mic: line(html`<path d="M12 4a2.5 2.5 0 0 1 2.5 2.5v5a2.5 2.5 0 0 1-5 0v-5A2.5 2.5 0 0 1 12 4zM6 11a6 6 0 0 0 12 0M12 17v3"/>`),
}

export function billLines(items) {
  return items.map((item) => {
    const { dish, option } = dishParts(item.name)
    return html`<li>${foodMark(item.vegType)}<span class="grow">${dish}<small>${option} × ${item.quantity}</small></span><span class="num">${rupees(item.lineTotalPaise)}</span></li>`
  })
}

/** The paper bill used for the cart, the review and the receipt. */
export function bill({ title, note, items, subtotalPaise, deliveryFeePaise, totalPaise, footer }) {
  return html`<section class="bill" aria-label="${title}">
    <h2>${title}</h2>
    ${note && html`<p class="bill-note">${note}</p>`}
    ${items?.length && html`<ul class="bill-lines">${billLines(items)}</ul>`}
    <dl class="bill-sums">
      <div><dt>Subtotal</dt><dd class="num">${rupees(subtotalPaise)}</dd></div>
      <div><dt>Delivery</dt><dd class="num">${rupees(deliveryFeePaise)}</dd></div>
      <div class="bill-total"><dt>Total</dt><dd class="num">${rupees(totalPaise)}</dd></div>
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

export const stepper = (quantity, label, id = '') => html`<span class="stepper" role="group" aria-label="Quantity of ${label}">
  <button type="button" data-action="less" data-id="${id}" aria-label="One less ${label}">−</button>
  <span class="num" aria-live="polite">${quantity}</span>
  <button type="button" data-action="more" data-id="${id}" aria-label="One more ${label}">+</button>
</span>`

export const emptyState = (title, text, action) => html`<div class="empty"><h2>${title}</h2><p>${text}</p>${action}</div>`

/** Says which allergies or diets told to Genie the labels here cannot answer. */
export function uncheckedNote(notice) {
  const text = uncheckedText(notice)
  return text ? html`<p class="note warn" data-unchecked>${text}</p>` : ''
}
export const errorState = (error) => html`<div class="empty" role="alert">
  <h2>That didn’t load</h2><p>${error.message}</p><button class="btn secondary" data-action="retry">Try again</button></div>`

export const skeletons = (count, className) => html`<div class="${className}" aria-hidden="true">${Array.from({ length: count }, () => html`<div class="skeleton"></div>`)}</div>`
