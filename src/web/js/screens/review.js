// The only place an order can be placed. Genie and MCP clients prepare; the customer confirms here.
import { backend } from '../api.js'
import { lampScene } from '../brand.js'
import { checkoutSteps, emptyState, errorState, icons, previewBill } from '../components.js'
import { busy, focusHeading, html, onActions, patch, toast, toastOnArrival } from '../dom.js'
import { refreshCart, tabMemory } from '../store.js'
import { rupees } from '../format.js'
import { calm, splash } from '../motion.js'

/** How long the server holds a price, for the bar only. Whether it has run out is always read from the order itself. */
const HOLD_SECONDS = 600
const LAST_CALL = 60
const EXPLAIN = {
  CART_CHANGED: 'Your cart changed after this price was locked.',
  SNAPSHOT_MISMATCH: 'A price or detail changed since this was prepared.',
  CONFIRMATION_EXPIRED: 'This price was held for 10 minutes and has expired.',
  RESTAURANT_CLOSED: 'The restaurant has just closed.',
}

export function review(root, { id }) {
  let order = null
  let error = null
  let accepted = false
  let timer = null
  let news = ''
  const note = tabMemory.get('note')

  const secondsLeft = () => Math.max(0, Math.floor((new Date(order.expiresAt) - Date.now()) / 1000))
  const holdText = () => {
    const s = secondsLeft()
    return s > 0 ? `Price held for ${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}` : 'This price has expired'
  }

  const lastCall = () => secondsLeft() <= LAST_CALL

  function draw() {
    if (error) return patch(root, html`<div class="page narrow"><h1>Review your order</h1>${errorState(error)}</div>`)
    if (!order) return patch(root, html`<div class="page narrow"><h1>Review your order</h1><div class="skeleton tall"></div></div>`)
    if (order.state === 'EXPIRED' || order.problem || secondsLeft() === 0) {
      const waiting = root.querySelector('.hold')
      const inside = document.activeElement === document.body || root.contains(document.activeElement)
      patch(root, html`<div class="page narrow"><h1>Review your order</h1>
        ${emptyState('This needs a fresh look', `${order.problem ?? EXPLAIN.CONFIRMATION_EXPIRED} Nothing has been ordered.`,
          html`<button class="btn" data-action="fresh">Check again with today’s prices</button><a class="btn secondary" href="#/cart">Back to cart</a>`)}</div>`)
      // The order went away while it was being looked at: say so, and put the keyboard where the way forward is.
      const heading = root.querySelector('.empty h2')
      heading.nextElementSibling.id = 'fresh-why'
      heading.setAttribute('aria-describedby', 'fresh-why')
      if (waiting && inside) focusHeading(heading)
      return
    }
    const { restaurant, delivery_address: address, delivery_city: city } = order.snapshot
    patch(root, html`<div class="page narrow"><a class="crumb" href="#/cart">${icons.back}Back to cart</a>
      ${checkoutSteps(1)}<h1>Review your order</h1><p class="muted">Nothing is ordered until you confirm.</p>
      ${previewBill(order, restaurant.name, `About ${restaurant.eta_minutes} min: ${restaurant.prep_minutes} to cook, ${restaurant.travel_minutes} to reach you`, html`
        <div class="bill-row"><span><small>Delivering to</small>${address}, ${city}</span></div>
        ${note && html`<div class="bill-row"><span><small>Note</small>${note}</span></div>`}
        ${order.highValue && html`<label class="large-order"><input type="checkbox" data-large ${accepted && html`checked`}><span>This is a large order. I’m happy to confirm a total above ₹2,000.</span></label>`}
        <div class="hold ${lastCall() && 'last-call'}"><p class="bill-note num" role="timer" data-hold>${holdText()}</p><div class="hold-bar" aria-hidden="true"><i data-hold-bar></i></div><p class="sr" role="status" data-hold-news>${news}</p></div>
        <div class="pay"><button class="btn wide big" data-action="confirm" ${order.highValue && !accepted && html`disabled`}><span>Confirm order</span> <span>${rupees(order.totalPaise)}</span></button></div>`)}
      <div class="before-yes">${lampScene()}<ul class="promise">${['This price stays the same while it is held.', 'Nothing is placed until you press Confirm.', 'You can cancel until the kitchen starts cooking.'].map((line) => html`<li>${icons.leaf}<span>${line}</span></li>`)}</ul></div></div>`)
    drawHold()
  }

  const drawHold = () => { root.querySelector('[data-hold-bar]').style.scale = `${Math.min(1, secondsLeft() / HOLD_SECONDS)} 1` }

  async function load() {
    error = null
    draw()
    try {
      order = id ? await backend.confirmation(id) : await backend.preview()
      if (order.orderId) return location.replace(`#/orders/${order.orderId}`)
    } catch (failure) {
      if (failure.code === 'CONFIRMATION_NOT_FOUND') {
        // Editing the cart withdraws a prepared order, so an old link leads here.
        order = { state: 'EXPIRED', problem: 'This prepared order is no longer available.' }
      } else error = failure
    }
    if (!root.isConnected) return
    draw()
    clearInterval(timer)
    if (order?.expiresAt && order.state !== 'EXPIRED') timer = setInterval(tick, 1000)
  }
  function tick() {
    const hold = root.querySelector('[data-hold]')
    if (!hold) return
    hold.textContent = holdText()
    drawHold()
    if (lastCall() && !news) {
      news = 'This price is held for one more minute at most.'
      root.querySelector('[data-hold-news]').textContent = news
      root.querySelector('.hold').classList.add('last-call')
    }
    if (secondsLeft() === 0) { clearInterval(timer); draw() }
  }
  const finished = async (orderId) => {
    tabMemory.set('note', null)
    tabMemory.set(`chat.${order.confirmationId}`, null)
    // The server has said yes: the button says so itself for a moment, on the way to the order.
    const button = root.querySelector('[data-action=confirm]')
    if (button) {
      button.classList.add('ordered')
      button.removeAttribute('aria-busy')
      patch(button, html`${icons.check}<span>Order placed</span>`)
      splash(button)
    }
    await Promise.all([refreshCart().catch(() => {}), button && !calm() && new Promise((resolve) => setTimeout(resolve, 650))])
    if (root.isConnected) location.replace(`#/orders/${orderId}?new=1`)
  }

  async function confirm() {
    const { confirmationId, snapshotHash, highValue } = order
    try {
      await backend.approve(confirmationId, 'NORMAL', snapshotHash)
      if (highValue && accepted) await backend.approve(confirmationId, 'HIGH_VALUE', snapshotHash)
      const conversationId = tabMemory.get(`chat.${confirmationId}`)
      const { order: placed } = await backend.placeOrder({
        confirmationId,
        // The same key on every retry, so a lost reply can never turn into a second order.
        idempotencyKey: `web-${confirmationId}`,
        ...(note ? { deliveryInstructions: note } : {}),
        ...(conversationId ? { conversationId } : {}),
      })
      await finished(placed.id)
    } catch (failure) {
      // The order may have gone through even though the answer was lost: ask before saying anything.
      const state = await backend.confirmation(confirmationId).catch(() => null)
      if (state?.orderId) return finished(state.orderId)
      if (EXPLAIN[failure.code]) {
        order.problem = EXPLAIN[failure.code]
        draw()
      } else {
        toast(failure.code === 'NETWORK' ? 'We couldn’t reach the server, so we don’t know yet if this went through. Confirm again: it can’t place the order twice.' : failure.message, 'error')
      }
    }
  }

  load()
  const onChange = (event) => {
    if (!event.target.matches('[data-large]')) return
    accepted = event.target.checked
    root.querySelector('[data-action=confirm]').disabled = !accepted
  }
  root.addEventListener('change', onChange)
  const off = onActions(root, {
    retry: load,
    confirm: (el) => busy(el, 'Placing your order…', confirm),
    fresh: (el) => busy(el, 'Checking…', async () => {
      try {
        location.replace(`#/review/${(await backend.preview()).confirmationId}`)
      } catch (failure) {
        toastOnArrival(failure.message, 'error')
        location.hash = '#/cart'
      }
    }),
  })
  return () => { clearInterval(timer); off() }
}
