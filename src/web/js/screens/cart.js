import { backend } from '../api.js'
import { changeQuantity, stepQuantity } from '../cart-actions.js'
import { cartBill, checkoutSteps, emptyState, errorState, facts, foodMark, icons, price, stepper, uncheckedNote } from '../components.js'
import { busy, focusHeading, html, onActions, openDialog, patch, toast } from '../dom.js'
import { dishParts, misfitText, openText, rupees, spice } from '../format.js'
import { fadeAway, glide } from '../motion.js'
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
    // Not known yet: offering to create a link would be wrong for someone who has one.
    if (group === undefined) return ''
    if (!group || group.restaurantId !== store.cart.restaurant.id) {
      return html`<section class="panel group-panel"><h2>Order with friends</h2><p>Share a link. They add dishes to this cart, and you confirm and place the order.</p>
        <button class="btn secondary" data-action="group-start">${icons.friends}Create a link</button></section>`
    }
    return html`<section class="panel group-panel"><h2>Ordering with friends</h2>
      <p>${group.members.length ? `${group.members.join(', ')} joined.` : 'Nobody has joined yet.'} Dishes follow your saved preferences and what you told Genie.</p>
      <label class="field"><span class="sr">Link for friends</span><input readonly value="${groupLink()}" data-link></label>
      <div class="actions"><button class="btn secondary" data-action="group-share">${navigator.share ? 'Share link' : 'Copy link'}</button><button class="link quiet" data-action="group-stop">Stop sharing</button></div></section>`
  }

  /** When a dish leaves, whoever took it out, its row fades and the rows under it close the gap. */
  function draw() {
    const kept = new Set(store.cart?.items.map((item) => item.dishId))
    const gone = [...root.querySelectorAll('.lines > .line[data-key]')].filter((row) => !kept.has(row.dataset.key))
      .map((row) => [row, { top: row.offsetTop, left: row.offsetLeft, width: row.offsetWidth }])
    if (gone.length === 0) return drawPage()
    glide(() => root.querySelectorAll('.lines > .line, .lines ~ *'), drawPage)
    const list = root.querySelector('.lines')
    if (list) gone.forEach(([row, place]) => fadeAway(row, list, place))
  }
  /** Updated in place, so a late answer never takes away a note being typed. */
  function drawPage() {
    const data = store.cart
    if (error) return patch(root, html`<div class="page"><h1>Your cart</h1>${errorState(error)}</div>`)
    if (!data?.items.length) {
      return patch(root, html`<div class="page" data-key="empty"><h1 class="sr">Your cart</h1>${emptyState('Nothing here yet', 'Browse restaurants, or tell Genie what you feel like.',
        html`<a class="btn" href="#/explore">Explore restaurants</a><a class="btn accent" href="#/genie">Ask Genie</a>`)}</div>`)
    }
    const problems = data.items.filter((item) => !item.eligible)
    const canReview = problems.length === 0 && data.restaurantOrderable
    const { profile } = store.user
    patch(root, html`<div class="page with-side wide-side" data-key="filled"><div>
      ${checkoutSteps(0)}
      <h1>Your cart</h1>
      <div class="muted">${facts(html`From <a href="#/restaurant/${data.restaurant.id}">${data.restaurant.name}</a>`, openText(data.restaurant), data.restaurant.estimatedEtaMinutes && `About ${data.restaurant.estimatedEtaMinutes} min`)}</div>
      ${!data.restaurantOrderable && html`<p class="note warn" role="alert" data-key="shut">${data.restaurant.name} isn’t taking orders right now. Your cart is saved for later.</p>`}
      ${problems.length > 0 && html`<p class="note warn" role="alert" data-key="misfit">Some dishes don’t fit your saved preferences or what you told Genie. Remove them to continue.</p>`}
      ${uncheckedNote(data.restrictionNotice)}
      <ul class="lines">${data.items.map((item) => {
        const { dish, option } = dishParts(item.name)
        return html`<li class="line" data-key="${item.dishId}">${dishPhoto(item.name)}<div class="grow"><h2>${foodMark(item.vegType)}<span>${dish}</span></h2>
          <div class="muted">${facts(option, spice(item.spiceLevel), `${rupees(item.unitPricePaise)} each`)}</div>
          ${addedBy(item.dishId)}
          ${!item.eligible && html`<p class="warn-text">${misfitText(item, profile)}</p>`}
          <button class="link quiet" data-action="remove" data-id="${item.dishId}" aria-label="Remove ${dish}">Remove</button></div>
          ${stepper(item.quantity, dish, item.dishId)}<span class="num line-total"><b>${price(item.lineTotalPaise)}</b></span></li>`
      })}</ul>
      <label class="field"><span>Note for delivery (optional)</span><input data-note maxlength="500" placeholder="Gate code, landmark or where to leave it" value="${tabMemory.get('note')}"></label>
      <button class="link quiet" data-action="clear">Clear cart</button>
      ${groupPanel()}</div>
      <aside class="side">${cartBill(data, 'Your bill', 'Prices are checked again before you confirm', html`
        <div class="bill-row"><span><small>Delivering to</small>${profile.deliveryAddress}, ${profile.city}</span><a href="#/account">Change</a></div>
        <div class="pay"><button class="btn wide big" data-action="review" ${!canReview && html`disabled`}>Review order</button></div>`)}</aside></div>`)
  }

  async function load() {
    error = null
    try { await refreshCart() } catch (failure) { error = failure }
    if (root.isConnected) draw()
  }
  const place = (id) => [...root.querySelectorAll('.lines [data-action=remove]')].findIndex((el) => el.dataset.id === id)
  /** After a dish has left, the keyboard goes to the dish that took its place, else the last one, else the page's heading. */
  function focusAfter(at) {
    const left = root.querySelectorAll('.lines > .line[data-key] [data-action=remove]')
    const next = left[Math.min(at, left.length - 1)]
    if (next) next.focus({ preventScroll: true })
    else focusHeading(root.querySelector('.empty h2'))
  }
  const step = async (el, change) => {
    const { action, id } = el.dataset
    const at = place(id)
    await stepQuantity(el, change)
    draw()
    const same = root.querySelector(`.line[data-key] [data-action="${action}"][data-id="${id}"]`)
    if (same) same.focus()
    else focusAfter(at)
  }
  draw()
  load()
  const saveNote = (event) => { if (event.target.matches('[data-note]')) tabMemory.set('note', event.target.value) }
  root.addEventListener('input', saveNote)
  // Friends' changes arrive live.
  const stopFollowing = subscribe(() => { if (root.isConnected && store.user) draw() })
  const off = onActions(root, {
    'group-start': (el) => busy(el, 'Creating…', async () => {
      try { setGroup((await backend.startGroup()).group) } catch (failure) { toast(failure.message, 'error') }
    }),
    'group-share': async () => {
      const text = `Add what you want to our ${store.cart.restaurant.name} order`
      if (navigator.share) return navigator.share({ title: 'Twiggy Genie group order', text, url: groupLink() }).catch(() => {})
      await navigator.clipboard.writeText(groupLink()).then(() => toast('Link copied. Send it to your friends.', 'success'), () => root.querySelector('[data-link]').select())
    },
    'group-stop': async () => {
      try { await backend.closeGroup(); setGroup(null) } catch (failure) { toast(failure.message, 'error') }
    },
    retry: load,
    less: (el) => step(el, -1),
    more: (el) => step(el, 1),
    remove: async (el) => {
      const { id } = el.dataset
      const at = place(id)
      // One press is enough: a second one would ask to remove a dish that has gone.
      el.disabled = true
      await changeQuantity(id, 0)
      draw()
      const still = root.querySelector(`.line[data-key] [data-action=remove][data-id="${id}"]`)
      if (still) still.focus({ preventScroll: true })
      else focusAfter(at)
    },
    clear: async () => {
      const choice = await openDialog(html`<h2>Clear your cart?</h2><p>This removes every dish.</p><div class="dialog-actions">
        <button class="btn danger" data-action="close" data-value="yes">Clear cart</button><button class="btn secondary" data-action="close">Keep it</button></div>`)
      if (choice !== 'yes') return
      try { setCart(await backend.clearCart()); draw(); focusAfter(0) } catch (failure) { toast(failure.message, 'error') }
    },
    review: (el) => busy(el, 'Checking prices…', async () => {
      try {
        const preview = await backend.preview()
        location.hash = `#/review/${preview.confirmationId}`
      } catch (failure) {
        toast(failure.message, 'error')
        await load()
      }
    }),
  })
  return () => { stopFollowing(); off() }
}
