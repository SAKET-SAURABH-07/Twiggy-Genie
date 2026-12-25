import { backend } from '../api.js'
import { changeQuantity } from '../cart-actions.js'
import { cartBill, emptyState, errorState, foodMark, stepper, uncheckedNote } from '../components.js'
import { busy, html, onActions, openDialog, paint, toast } from '../dom.js'
import { dishParts, misfitText, openText, rupees, spice } from '../format.js'
import { dishPhoto } from '../photos.js'
import { refreshCart, setCart, setGroup, store, subscribe, tabMemory } from '../store.js'

export function cart(root) {
  let error = null

  const groupLink = () => `${location.origin}/#/group/${store.group.code}`
  /** "Asha × 2, you × 1" under a dish, once friends have added something. */
  const addedBy = (dishId) => {
    const lines = (store.group?.lines ?? []).filter((l) => l.dishId === dishId)
    return lines.some((l) => l.by) && html`<p class="muted small">${lines.map((l) => `${l.by ?? 'you'} × ${l.quantity}`).join(', ')}</p>`
  }
  function groupPanel() {
    const group = store.group
    if (!group || group.restaurantId !== store.cart.restaurant.id) {
      return html`<section class="note group-panel"><h2>Order with friends</h2><p>Share a link. They add dishes to this cart, and you confirm and place the order.</p>
        <button class="btn secondary" data-action="group-start">Create a link</button></section>`
    }
    return html`<section class="note group-panel"><h2>Ordering with friends</h2>
      <p>${group.members.length ? `${group.members.join(', ')} joined.` : 'Nobody has joined yet.'} Dishes follow your saved preferences and what you told Genie.</p>
      <label class="field"><span class="sr">Link for friends</span><input readonly value="${groupLink()}" data-link></label>
      <div class="actions"><button class="btn secondary" data-action="group-share">${navigator.share ? 'Share link' : 'Copy link'}</button><button class="link quiet" data-action="group-stop">Stop sharing</button></div></section>`
  }

  /** Draws the cart but keeps the same note box, so a late answer never takes away what someone typed or their place in it. */
  function draw() {
    const box = root.querySelector('[data-note]')
    const typing = box !== null && box === document.activeElement
    const { selectionStart, selectionEnd } = box ?? {}
    paintCart()
    const fresh = root.querySelector('[data-note]')
    if (!box || !fresh) return
    fresh.replaceWith(box)
    if (!typing) return
    box.focus({ preventScroll: true })
    box.setSelectionRange(selectionStart, selectionEnd)
  }

  function paintCart() {
    const data = store.cart
    if (error) return paint(root, html`<div class="page"><h1>Your cart</h1>${errorState(error)}</div>`)
    if (!data?.items.length) {
      return paint(root, html`<div class="page"><h1>Your cart</h1>${emptyState('Nothing here yet', 'Browse restaurants, or tell Genie what you feel like.',
        html`<a class="btn" href="#/explore">Explore restaurants</a><a class="btn secondary" href="#/genie">Ask Genie</a>`)}</div>`)
    }
    const problems = data.items.filter((item) => !item.eligible)
    const canReview = problems.length === 0 && data.restaurantOrderable
    const { profile } = store.user
    paint(root, html`<div class="page with-side wide-side"><div>
      <h1>Your cart</h1>
      <p class="muted">From <a href="#/restaurant/${data.restaurant.id}">${data.restaurant.name}</a> · ${openText(data.restaurant)}${data.restaurant.estimatedEtaMinutes && ` · about ${data.restaurant.estimatedEtaMinutes} min`}</p>
      ${!data.restaurantOrderable && html`<p class="note warn" role="alert">${data.restaurant.name} isn’t taking orders right now. Your cart is saved for later.</p>`}
      ${problems.length > 0 && html`<p class="note warn" role="alert">Some dishes don’t fit your saved preferences or what you told Genie. Remove them to continue.</p>`}
      ${uncheckedNote(data.restrictionNotice)}
      <ul class="lines">${data.items.map((item) => {
        const { dish, option } = dishParts(item.name)
        return html`<li class="line">${dishPhoto(item.name)}<div class="grow"><h2>${foodMark(item.vegType)}<span>${dish}</span></h2>
          <p class="muted">${option} · ${spice(item.spiceLevel)} · ${rupees(item.unitPricePaise)} each</p>
          ${addedBy(item.dishId)}
          ${!item.eligible && html`<p class="warn-text">${misfitText(item, profile)}</p>`}
          <button class="link quiet" data-action="remove" data-id="${item.dishId}" aria-label="Remove ${dish}">Remove</button></div>
          ${stepper(item.quantity, dish, item.dishId)}<b class="num line-total">${rupees(item.lineTotalPaise)}</b></li>`
      })}</ul>
      <label class="field"><span>Note for delivery (optional)</span><input data-note maxlength="500" placeholder="Gate code, landmark or where to leave it" value="${tabMemory.get('note')}"></label>
      <button class="link quiet" data-action="clear">Clear cart</button>
      ${groupPanel()}</div>
      <aside class="side">${cartBill(data, 'Your bill', 'Prices are checked again before you confirm', html`
        <div class="bill-row"><span><small>Delivering to</small>${profile.deliveryAddress}, ${profile.city}</span><a href="#/account">Change</a></div>
        <button class="btn wide" data-action="review" ${!canReview && html`disabled`}>Review order</button>`)}</aside></div>`)
  }

  async function load() {
    error = null
    try { await refreshCart() } catch (failure) { error = failure }
    if (root.isConnected) draw()
  }
  const step = async (el, change) => {
    const item = store.cart.items.find((i) => i.dishId === el.dataset.id)
    if (!item || item.quantity + change > 50) return
    const { action, id } = el.dataset
    el.closest('.stepper').querySelectorAll('button').forEach((b) => { b.disabled = true })
    await changeQuantity(item.dishId, item.quantity + change)
    draw()
    root.querySelector(`[data-action="${action}"][data-id="${id}"]`)?.focus()
  }
  draw()
  load()
  const saveNote = (event) => { if (event.target.matches('[data-note]')) tabMemory.set('note', event.target.value) }
  root.addEventListener('input', saveNote)
  // Friends' changes arrive live. Do not redraw under someone typing a note.
  const stopFollowing = subscribe(() => { if (root.isConnected && !root.querySelector('[data-note]:focus')) draw() })
  const off = onActions(root, {
    'group-start': (el) => busy(el, 'Creating…', async () => {
      try { setGroup((await backend.startGroup()).group) } catch (failure) { toast(failure.message) }
    }),
    'group-share': async () => {
      const text = `Add what you want to our ${store.cart.restaurant.name} order`
      if (navigator.share) return navigator.share({ title: 'Twiggy Genie group order', text, url: groupLink() }).catch(() => {})
      await navigator.clipboard.writeText(groupLink()).then(() => toast('Link copied. Send it to your friends.'), () => root.querySelector('[data-link]').select())
    },
    'group-stop': async () => {
      try { await backend.closeGroup(); setGroup(null) } catch (failure) { toast(failure.message) }
    },
    retry: load,
    less: (el) => step(el, -1),
    more: (el) => step(el, 1),
    remove: async (el) => { await changeQuantity(el.dataset.id, 0); draw() },
    clear: async () => {
      const choice = await openDialog(html`<h2>Clear your cart?</h2><p>This removes every dish.</p><div class="dialog-actions">
        <button class="btn" data-action="close" data-value="yes">Clear cart</button><button class="btn secondary" data-action="close">Keep it</button></div>`)
      if (choice !== 'yes') return
      try { setCart(await backend.clearCart()); draw() } catch (failure) { toast(failure.message) }
    },
    review: (el) => busy(el, 'Checking prices…', async () => {
      try {
        const preview = await backend.preview()
        location.hash = `#/review/${preview.confirmationId}`
      } catch (failure) {
        toast(failure.message)
        await load()
      }
    }),
  })
  return () => { stopFollowing(); off() }
}
