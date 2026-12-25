import { backend } from '../api.js'
import { replaceCart } from '../cart-actions.js'
import { onOrderUpdate, onReconnect } from '../live.js'
import { bill, emptyState, errorState, facts, icons, orderItems, orderBars, skeletons, thali } from '../components.js'
import { busy, html, onActions, openDialog, patch, toast, toastOnArrival, within } from '../dom.js'
import { settle } from '../motion.js'
import { dishParts, orderNumber, rupees, STATUS, time, when } from '../format.js'
import { dishPhoto } from '../photos.js'
import { store } from '../store.js'

const JOURNEY = ['PLACED', 'ACCEPTED', 'PREPARING', 'OUT_FOR_DELIVERY', 'DELIVERED']
/** The table fills as the order moves on: bowls served at each step it has really reached. */
const SERVED = { PLACED: 1, ACCEPTED: 3, PREPARING: 5, OUT_FOR_DELIVERY: 6, DELIVERED: 7, CANCELLED: 0 }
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
  let shown = false
  const row = (order) => html`<li data-key="${order.id}"><a class="order-row" href="#/orders/${order.id}">${dishPhoto(order.items[0].dishName)}<div class="grow"><h3>${order.restaurantName}</h3>
      <p class="muted clip">${summary(order)}</p><p class="muted small">${when(order.createdAt)}</p></div>
      <div class="order-side"><b class="num">${rupees(order.totalPaise)}</b><span class="status ${order.status.toLowerCase()}">${STATUS[order.status].title}</span></div></a></li>`
  const live = (order) => html`<li data-key="${order.id}"><a class="order-row order-card" href="#/orders/${order.id}"><div class="grow"><div class="between"><div><p class="muted">${order.restaurantName}</p><h3>${STATUS[order.status].title}</h3></div><b class="num">${rupees(order.totalPaise)}</b></div>
      <p class="muted clip">${summary(order)}</p>${order.estimatedDeliveryAt && html`<p>Expected around <b class="num">${time(order.estimatedDeliveryAt)}</b></p>`}${orderBars(order.status)}</div></a></li>`
  function draw() {
    const active = (list ?? []).filter((o) => ACTIVE.has(o.status))
    const past = (list ?? []).filter((o) => !ACTIVE.has(o.status))
    const fresh = patch(root, html`<div class="page medium"><h1>My orders</h1>${error ? errorState(error) : !list ? skeletons(3, 'rows stack') : list.length === 0
      ? emptyState('No orders yet', 'When you confirm an order it will show up here.', html`<a class="btn" href="#/explore">Explore restaurants</a>`)
      : html`${active.length > 0 && html`<h2 data-key="active">On the go</h2><ul class="rows" data-key="active-list">${active.map(live)}</ul>`}${past.length > 0 && html`<h2 data-key="past">Earlier</h2><ul class="rows" data-key="past-list">${past.map(row)}</ul>`}`}</div>`)
    // The first few together when the list arrives; later only an order that is new here or has moved to Earlier.
    settle(within(fresh, '.rows > li').slice(0, 4), { rise: 6, step: shown ? 0 : 30 })
    shown = Boolean(list)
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
  let news = ''

  function timeline({ order, history }) {
    const reached = new Map(history.map((h) => [h.toStatus, h]))
    const steps = order.status === 'CANCELLED' ? [...JOURNEY.filter((s) => reached.has(s)), 'CANCELLED'] : JOURNEY
    return html`<ol class="timeline">${steps.map((s) => {
      const event = reached.get(s)
      const state = s === order.status ? (s === 'DELIVERED' ? 'done' : 'now') : event ? 'done' : 'next'
      return html`<li class="${state} ${s === 'CANCELLED' && 'cancelled'}" data-key="${s}" ${state === 'now' && html`aria-current="step"`}><i class="spot">${icons[s]}</i><span>${STATUS[s].step}</span>${event && html`<time class="num" datetime="${event.createdAt}">${time(event.createdAt)}</time>`}</li>`
    })}</ol>`
  }
  function draw() {
    if (error) return patch(root, html`<div class="page medium"><a class="crumb" href="#/orders">${icons.back}All orders</a><h1 class="sr">Order</h1>${error.status === 404
      ? emptyState('We can’t find that order', 'It may belong to another account.', html`<a class="btn" href="#/orders">My orders</a>`) : errorState(error)}</div>`)
    if (!data) return patch(root, html`<div class="page medium"><h1 class="sr">Your order</h1><div class="skeleton tall"></div></div>`)
    const { order, history } = data
    const simulated = history.some((h) => h.simulated)
    patch(root, html`<section class="track-hero band"><div class="track-in"><div>
      <a class="crumb" href="#/orders">${icons.back}All orders</a>
      ${isNew && order.status === 'PLACED' && html`<br><span class="order-placed">${icons.check} Order placed</span>`}
      <h1 data-status>${STATUS[order.status].title}</h1><p class="sr" role="status">${news}</p>
      <div class="muted">${facts(`Order ${orderNumber(order.id)}`, order.restaurantName)}</div>
      ${ACTIVE.has(order.status) && order.estimatedDeliveryAt && html`<p class="eta">Expected around <b class="num">${time(order.estimatedDeliveryAt)}</b></p>`}
      ${order.cancellationReason && html`<p class="muted">Reason: ${order.cancellationReason}</p>`}</div>
      ${thali(SERVED[order.status], order.status === 'CANCELLED' ? 'off' : '')}
      ${timeline(data)}</div></section>
      <div class="page with-side"><div>
      <p class="muted">${simulated ? 'This is a demo: progress is simulated, not reported by a real kitchen or courier.' : ACTIVE.has(order.status) ? 'Updates here by itself. This shows order progress, not a courier’s location.' : ''}</p>
      <div class="actions">${order.canCancel && html`<button class="btn danger" data-action="cancel">Cancel order</button>`}
        ${!ACTIVE.has(order.status) && html`<button class="btn accent" data-action="again">Order again</button>`}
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
    // The heading and the timeline show the change; this says it aloud.
    if (!first && data) news = STATUS[data.order.status].title
    draw()
    if (data) document.title = `${STATUS[data.order.status].title} · Twiggy Genie`
  }
  draw()
  load()
  const stops = [onOrderUpdate((event) => event.order.id === id && load()), onReconnect(load), poll(load, () => !data || ACTIVE.has(data.order.status)), onActions(root, {
    retry: load,
    cancel: async () => {
      const reason = await openDialog(html`<h2>Cancel this order?</h2><p>You can do this until the kitchen starts cooking.</p><div class="dialog-actions stack">
        ${['I ordered by mistake', 'It’s taking too long', 'I want to change something'].map((r) => html`<button class="btn danger" data-action="close" data-value="${r}">${r}</button>`)}
        <button class="btn" data-action="close">Keep my order</button></div>`)
      if (!reason) return
      try { await backend.cancelOrder(id, reason) } catch (failure) { toast(failure.message, 'error') }
      await load()
    },
    again: (el) => busy(el, 'Filling your cart…', async () => {
      const { order } = data
      try {
        if (store.cart?.items.length) {
          const choice = await openDialog(html`<h2>Replace your cart?</h2><p>Your current dishes will be removed.</p><div class="dialog-actions">
            <button class="btn danger" data-action="close" data-value="yes">Replace it</button><button class="btn secondary" data-action="close">Keep my cart</button></div>`)
          if (choice !== 'yes') return
        }
        const refused = await replaceCart(order.restaurantId, order.items)
        if (!root.isConnected) return
        const why = 'no longer available, or not a fit for your saved preferences or what you told Genie'
        if (refused.length === order.items.length) return showAgainProblem(`These dishes can’t be added now: ${why}. Your cart is as it was.`, false)
        if (refused.length) toastOnArrival(`Not added: ${refused.map((item) => item.dishName).join(', ')} (${why}).`, 'error')
        location.hash = '#/cart'
      } catch (failure) {
        // Below 500 the server wrote the reason for the customer, such as a closed restaurant.
        const reason = failure.status >= 500 ? '' : ` ${failure.message}`
        const text = `We couldn’t fill your cart.${reason} ${failure.cartKept ? 'Your cart is as it was.' : 'We couldn’t put your earlier cart back either, so please check it.'}`
        if (root.isConnected) showAgainProblem(text, true)
        else toast(text, 'error')
      }
    }),
  })]
  return () => stops.forEach((stop) => stop())
}
