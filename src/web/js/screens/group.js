// The page a friend opens from a group order link. No account needed: just a name.
import { backend } from '../api.js'
import { lampScene } from '../brand.js'
import { addWord, emptyState, errorState, facts, foodMark, price, rating, stepper, thali } from '../components.js'
import { busy, html, onActions, patch, toast } from '../dom.js'
import { allergenText, dishParts, openText, plural, rupees, spice, STATUS } from '../format.js'
import { dishPhoto, photo, restaurantPhotoName } from '../photos.js'

const REFRESH_MS = 4000

// Remembers "which friend am I" for this link in this browser.
const memory = {
  key: (code) => `twiggy.group.${code}`,
  get(code) { try { return localStorage.getItem(this.key(code)) } catch { return null } },
  set(code, value) { try { localStorage.setItem(this.key(code), value) } catch { /* joins again next time */ } },
}

export function group(root, { id: code }) {
  let member = memory.get(code)
  let data = null
  let error = null
  let lastDrawn = ''
  let saving = 0

  const order = () => html`<section class="bill" aria-label="The order so far"><h2>The order so far</h2>
    ${data.items.length === 0 ? html`<p class="bill-note">Nothing yet. Be the first to add something.</p>` : html`
      <ul class="bill-lines">${data.items.map((i) => html`<li data-key="${i.dishId ?? i.name}">${foodMark(i.vegType)}<span class="grow">${dishParts(i.name).dish}<small>${i.lines.map((l) => `${l.by ?? data.hostName} × ${l.quantity}`).join(', ')}</small></span><span class="num">${rupees(i.lineTotalPaise)}</span></li>`)}</ul>
      <dl class="bill-sums"><div class="bill-total"><dt>Total</dt><dd class="num">${price(data.totalPaise)}</dd></div></dl>
      <p class="bill-note">With delivery. ${data.hostName} confirms and places the order.</p>`}</section>`

  function draw() {
    if (error) return patch(root, html`<div class="page narrow"><h1>Group order</h1>${error.status === 404
      ? emptyState('This link isn’t valid', 'Ask your friend to send it again.', '') : errorState(error)}</div>`)
    if (!data) return patch(root, html`<div class="page"><h1 class="sr">Group order</h1><div class="skeleton tall"></div></div>`)
    const { restaurant: r, hostName } = data
    if (data.status !== 'OPEN') {
      const placed = data.status === 'ORDERED'
      return patch(root, html`<div class="page narrow"><div class="empty">${placed ? thali(7) : lampScene()}<h1>${placed ? 'Ordered!' : 'This group order is closed'}</h1>
        <p>${placed ? `${hostName} placed the order with ${r.name}.` : `${hostName} stopped sharing it. Ask them for a new link.`}</p>
        ${placed && data.orderStatus && html`<p class="eta"><b>${STATUS[data.orderStatus].title}</b></p>`}</div></div>`)
    }
    const joined = Boolean(data.me)
    patch(root, html`<section class="place band">${photo(restaurantPhotoName({ ...r, matchingDishes: data.menu }), 'place-photo', { eager: true })}<div class="place-text">
        <p class="lead">${hostName}’s group order</p><h1>${r.name}</h1><ul class="facts">${r.rating && html`<li>${rating(r.rating)}</li>`}<li>${r.cuisine}</li><li>${openText(r)}</li></ul></div></section>
      <div class="page with-side"><div>
        ${!r.isOrderable && html`<p class="note warn">This restaurant isn’t taking orders right now.</p>`}
        ${joined ? html`<p class="muted">You’re in as ${data.me.name}. Add what you want; ${hostName} places the order.</p>` : html`
          <form class="panel join" data-submit="join"><label class="field grow"><span>Your name</span><input name="name" maxlength="40" autocomplete="given-name" required></label><button class="btn">Join</button></form>`}
        <ul class="rows menu-rows">${data.menu.map((d) => {
          const { dish, option } = dishParts(d.name)
          const mine = data.me?.quantities[d.id] ?? 0
          return html`<li class="menu-row" data-key="${d.id}">${dishPhoto(d.name)}<div class="grow"><h2>${foodMark(d.vegType)}<span>${dish}</span></h2>
            <div class="muted">${facts(option, spice(d.spiceLevel), html`<span class="price-text">${rupees(d.pricePaise)}</span>`)}</div><p class="muted small">${allergenText(d.allergens)}</p></div>
            ${joined && r.isOrderable && (mine > 0 ? stepper(mine, d.name, d.id) : html`<button class="btn secondary adder" data-action="more" data-id="${d.id}" aria-label="Add ${d.name}">${addWord()}</button>`)}</li>`
        })}</ul>
        ${data.hiddenDishes > 0 && html`<p class="muted note">${plural(data.hiddenDishes, 'dish', 'dishes')} left out to suit ${hostName}’s order. For your own allergies, check the labels above and ask the restaurant.</p>`}
      </div><aside class="side">${order()}</aside></div>`)
  }

  async function load() {
    if (saving) return
    try {
      const fresh = await backend.guestGroup(code, member)
      if (saving) return
      data = fresh
      error = null
    } catch (failure) { if (!data) error = failure }
    // Redraw only on a real change, and never while a name is being typed.
    const now = JSON.stringify(error ? error.code : data)
    if (!root.isConnected || now === lastDrawn || root.querySelector('input:focus')) return
    lastDrawn = now
    draw()
    if (data) document.title = `${data.hostName}’s group order · Twiggy Genie`
  }
  async function set(dishId, change, action) {
    const quantity = Math.max(0, Math.min(10, (data.me.quantities[dishId] ?? 0) + change))
    saving += 1
    try { data = await backend.setGuestQuantity(code, member, dishId, quantity) } catch (failure) { toast(failure.message, 'error') }
    saving -= 1
    lastDrawn = JSON.stringify(data)
    draw()
    root.querySelector(`[data-action="${action}"][data-id="${dishId}"]`)?.focus()
  }

  draw()
  load()
  const timer = setInterval(() => { if (!document.hidden) load() }, REFRESH_MS)
  const off = onActions(root, {
    retry: load,
    join: (form) => busy(form.querySelector('.btn'), 'Joining…', async () => {
      try {
        member = (await backend.joinGroup(code, new FormData(form).get('name'))).memberKey
        memory.set(code, member)
        document.activeElement?.blur()
        await load()
      } catch (failure) { toast(failure.message, 'error') }
    }),
    more: (el) => set(el.dataset.id, 1, 'more'),
    less: (el) => set(el.dataset.id, -1, 'less'),
  })
  return () => { clearInterval(timer); off() }
}
