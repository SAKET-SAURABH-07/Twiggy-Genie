import { backend } from '../api.js'
import { replaceCart } from '../cart-actions.js'
import { onOrderUpdate, onReconnect } from '../live.js'
import { bill, emptyState, errorState, icons, orderItems, skeletons } from '../components.js'
import { busy, html, onActions, openDialog, paint, toast } from '../dom.js'
import { dishParts, orderNumber, rupees, STATUS, time, when } from '../format.js'
import { store } from '../store.js'

const JOURNEY = ['PLACED', 'ACCEPTED', 'PREPARING', 'OUT_FOR_DELIVERY', 'DELIVERED']
const ACTIVE = new Set(['PLACED', 'ACCEPTED', 'PREPARING', 'OUT_FOR_DELIVERY'])
// Changes are pushed (live.js); this slow check only covers a stream that could not connect.
const REFRESH_MS = 20_000

export function orders(root, { id, query }) {
  return id ? orderDetail(root, id, query.get('new') === '1') : orderList(root)
}

/** Repeats a load while the tab is visible, so a hidden tab costs nothing. */
function poll(load, isActive) {
  const timer = setInterval(() => { if (!document.hidden && isActive()) load() }, REFRESH_MS)
  return () => clearInterval(timer)
}

const summary = (order) => order.items.map((i) => `${dishParts(i.dishName).dish}${i.quantity > 1 ? ` × ${i.quantity}` : ''}`).join(', ')

function orderList(root) {
  let list = null
  let error = null
  const row = (order) => html`<li><a class="order-row" href="#/orders/${order.id}"><div class="grow"><h3>${order.restaurantName}</h3>
      <p class="muted clip">${summary(order)}</p><p class="muted small">${when(order.createdAt)}</p></div>
      <div class="order-side"><b class="num">${rupees(order.totalPaise)}</b><span class="status ${order.status.toLowerCase()}">${STATUS[order.status].title.replace(/\..*/, '')}</span></div></a></li>`
  function draw() {
    const active = (list ?? []).filter((o) => ACTIVE.has(o.status))
    const past = (list ?? []).filter((o) => !ACTIVE.has(o.status))
    paint(root, html`<div class="page medium"><h1>My orders</h1>${error ? errorState(error) : !list ? skeletons(3, 'stack') : list.length === 0
      ? emptyState('No orders yet', 'When you confirm an order it will show up here.', html`<a class="btn" href="#/explore">Explore restaurants</a>`)
      : html`${active.length > 0 && html`<h2>On the go</h2><ul class="rows">${active.map(row)}</ul>`}${past.length > 0 && html`<h2>Earlier</h2><ul class="rows">${past.map(row)}</ul>`}`}</div>`)
  }
  async function load() {
    try { list = (await backend.orders()).orders; error = null } catch (failure) { if (!list) error = failure }
    if (root.isConnected) draw()
  }
  draw()
  load()
  const stops = [onOrderUpdate(load), onReconnect(load), poll(load, () => list?.some((o) => ACTIVE.has(o.status))), onActions(root, { retry: load })]
  return () => stops.forEach((stop) => stop())
}

function orderDetail(root, id, isNew) {
  let data = null
  let error = null
  let lastDrawn = ''
  /** Why "Order again" did not work. Stays on the page until the next try. */
  let againProblem = null

  function timeline({ order, history }) {
    const reached = new Map(history.map((h) => [h.toStatus, h]))
    const steps = order.status === 'CANCELLED' ? [...JOURNEY.filter((s) => reached.has(s)), 'CANCELLED'] : JOURNEY
    return html`<ol class="timeline">${steps.map((s) => {
      const event = reached.get(s)
      const state = s === order.status ? (s === 'DELIVERED' ? 'done' : 'now') : event ? 'done' : 'next'
      return html`<li class="${state} ${s === 'CANCELLED' && 'cancelled'}" ${state === 'now' && html`aria-current="step"`}><span>${STATUS[s].step}</span>${event && html`<time class="num" datetime="${event.createdAt}">${time(event.createdAt)}</time>`}</li>`
    })}</ol>`
  }
  function draw() {
    if (error) return paint(root, html`<div class="page medium"><a class="crumb" href="#/orders">All orders</a>${error.status === 404
      ? emptyState('We can’t find that order', 'It may belong to another account.', html`<a class="btn" href="#/orders">My orders</a>`) : errorState(error)}</div>`)
    if (!data) return paint(root, html`<div class="page medium"><div class="skeleton tall"></div></div>`)
    const { order, history } = data
    const simulated = history.some((h) => h.simulated)
    paint(root, html`<div class="page with-side"><div>
      <a class="crumb" href="#/orders">All orders</a>
      ${isNew && order.status === 'PLACED' && html`<p class="order-placed">${icons.check} Order placed</p>`}
      <h1 data-status>${STATUS[order.status].title}</h1>
      <p class="muted">Order ${orderNumber(order.id)} · ${order.restaurantName}</p>
      ${ACTIVE.has(order.status) && order.estimatedDeliveryAt && html`<p class="eta">Expected around <b class="num">${time(order.estimatedDeliveryAt)}</b></p>`}
      ${order.cancellationReason && html`<p class="muted">Reason: ${order.cancellationReason}</p>`}
      ${timeline(data)}
      <p class="muted small">${simulated ? 'This is a demo: progress is simulated, not reported by a real kitchen or courier.' : ACTIVE.has(order.status) ? 'Updates here by itself. This shows order progress, not a courier’s location.' : ''}</p>
      <div class="actions">${order.canCancel && html`<button class="btn secondary" data-action="cancel">Cancel order</button>`}
        ${!ACTIVE.has(order.status) && html`<button class="btn" data-action="again">Order again</button>`}
        <a class="btn secondary" href="#/genie">Ask Genie about this</a></div>
      ${againProblem && html`<div class="note warn again-problem" role="alert" data-again-error><p>${againProblem.text}</p>${againProblem.retry
        ? html`<button class="btn secondary" data-action="again">Try again</button>` : html`<a class="btn secondary" href="#/restaurant/${order.restaurantId}">See the menu</a>`}</div>`}</div>
      <aside class="side">${bill({ ...order, title: 'Receipt', note: `Confirmed by you, ${when(order.createdAt)}`, items: orderItems(order), footer: html`
        <div class="bill-row"><span><small>Delivering to</small>${order.deliveryAddress}, ${order.deliveryCity}</span></div>
        ${order.deliveryInstructions && html`<div class="bill-row"><span><small>Note</small>${order.deliveryInstructions}</span></div>`}` })}</aside></div>`)
  }
  function showAgainProblem(text, retry) {
    againProblem = { text, retry }
    draw()
    root.querySelector('[data-again-error] .btn')?.focus()
  }
  async function load() {
    try {
      data = await backend.track(id)
      error = null
    } catch (failure) {
      if (!data) error = failure
    }
    // Redraw only on a real change, so polling never steals focus or restarts a screen reader.
    const now = error ? error.code : `${data.order.status}`
    if (!root.isConnected || now === lastDrawn) return
    const first = lastDrawn === ''
    lastDrawn = now
    draw()
    if (!first && data) toast(STATUS[data.order.status].title)
    if (data) document.title = `${STATUS[data.order.status].title} · Twiggy Genie`
  }
  draw()
  load()
  const stops = [onOrderUpdate((event) => event.order.id === id && load()), onReconnect(load), poll(load, () => !data || ACTIVE.has(data.order.status)), onActions(root, {
    retry: load,
    cancel: async () => {
      const reason = await openDialog(html`<h2>Cancel this order?</h2><p>You can do this until the kitchen starts cooking.</p><div class="dialog-actions stack">
        ${['I ordered by mistake', 'It’s taking too long', 'I want to change something'].map((r) => html`<button class="btn secondary" data-action="close" data-value="${r}">${r}</button>`)}
        <button class="btn" data-action="close">Keep my order</button></div>`)
      if (!reason) return
      try { await backend.cancelOrder(id, reason) } catch (failure) { toast(failure.message) }
      await load()
    },
    again: (el) => busy(el, 'Filling your cart…', async () => {
      const { order } = data
      try {
        if (store.cart?.items.length) {
          const choice = await openDialog(html`<h2>Replace your cart?</h2><p>Your current dishes will be removed.</p><div class="dialog-actions">
            <button class="btn" data-action="close" data-value="yes">Replace it</button><button class="btn secondary" data-action="close">Keep my cart</button></div>`)
          if (choice !== 'yes') return
        }
        const refused = await replaceCart(order.restaurantId, order.items)
        if (!root.isConnected) return
        const why = 'no longer available, or not a fit for your saved preferences or what you told Genie'
        if (refused.length === order.items.length) return showAgainProblem(`These dishes can’t be added now: ${why}. Your cart is as it was.`, false)
        // Changing the page hides any message, so this one waits for the cart to open.
        if (refused.length) addEventListener('hashchange', () => toast(`Not added: ${refused.map((item) => item.dishName).join(', ')} (${why}).`), { once: true })
        location.hash = '#/cart'
      } catch (failure) {
        // Below 500 the server wrote the reason for the customer, such as a closed restaurant.
        const reason = failure.status >= 500 ? '' : ` ${failure.message}`
        const text = `We couldn’t fill your cart.${reason} ${failure.cartKept ? 'Your cart is as it was.' : 'We couldn’t put your earlier cart back either, so please check it.'}`
        if (root.isConnected) showAgainProblem(text, true)
        else toast(text)
      }
    }),
  })]
  return () => stops.forEach((stop) => stop())
}
