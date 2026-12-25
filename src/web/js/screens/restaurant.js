import { backend } from '../api.js'
import { addDish, changeQuantity } from '../cart-actions.js'
import { cartBill, errorState, foodMark, skeletons, stepper, uncheckedNote } from '../components.js'
import { busy, html, onActions, openDialog, paint } from '../dom.js'
import { allergenText, dishParts, openText, optionLabels, plural, rupees, spice } from '../format.js'
import { dishPhoto, photo, restaurantPhotoName } from '../photos.js'
import { cartCount, store, subscribe } from '../store.js'

/** Two rows that match in everything the menu records are one choice, not two. */
const sameChoice = (a, b) => ['option', 'pricePaise', 'spiceLevel', 'etaMinutes', 'rating', 'vegType', 'jainFriendly'].every((key) => a[key] === b[key]) && String(a.allergens) === String(b.allergens)

/** The menu lists each size as its own dish; show one card per dish with its options inside. */
function groupDishes(items) {
  const groups = new Map()
  for (const item of items) {
    const { dish, option } = dishParts(item.name)
    if (!groups.has(dish)) groups.set(dish, { dish, options: [] })
    const { options } = groups.get(dish)
    const choice = { ...item, option }
    if (!options.some((o) => sameChoice(o, choice))) options.push(choice)
  }
  for (const group of groups.values()) group.options.sort((a, b) => a.pricePaise - b.pricePaise || b.rating - a.rating)
  return [...groups.values()]
}

export function restaurant(root, { id }) {
  let menu = null
  let error = null
  const filter = { veg: false, mild: false, cheap: false }

  function visible() {
    return menu.items.filter((d) => (!filter.veg || d.vegType === 'veg') && (!filter.mild || d.spiceLevel <= 2) && (!filter.cheap || d.pricePaise < 30_000))
  }
  const range = (options) => {
    const levels = options.map((o) => o.spiceLevel)
    const [low, high] = [Math.min(...levels), Math.max(...levels)]
    return low === high ? spice(low) : `${spice(low)} to ${spice(high).toLowerCase()}`
  }
  const sideCart = () => {
    const cart = store.cart
    if (!cart?.items.length) return html`<div class="bill"><h2>Your cart</h2><p class="bill-note">Empty for now. Dishes you add appear here.</p></div>`
    return cartBill(cart, 'Your cart', cart.restaurant?.name, html`<a class="btn wide" href="#/cart">View cart</a>`)
  }

  function draw() {
    if (error) return paint(root, html`<div class="page">${errorState(error)}<p class="centre"><a href="#/explore">Back to Explore</a></p></div>`)
    if (!menu) return paint(root, html`<div class="page">${skeletons(4, 'cards two')}</div>`)
    const r = menu.restaurant
    const groups = groupDishes(visible())
    const chip = (key, label) => html`<button class="chip" data-action="filter" data-key="${key}" aria-pressed="${filter[key] ? 'true' : 'false'}">${label}</button>`
    const count = cartCount()
    const elsewhere = r.city !== store.user.profile.city
    const canOrder = r.isOrderable && !elsewhere
    paint(root, html`
      <section class="place">${photo(restaurantPhotoName({ ...r, matchingDishes: menu.items }), 'hero-photo', true)}<div class="place-text">
        <a class="crumb" href="#/explore">Explore</a><h1>${r.name}</h1>
        <p>${r.cuisine} · ${'₹'.repeat(r.priceBand)} · ★ ${r.rating} · ${openText(r)}${!elsewhere && r.estimatedEtaMinutes && ` · from about ${r.estimatedEtaMinutes} min`}</p></div></section>
      <div class="page with-side"><div>
        ${elsewhere && html`<p class="note warn">${r.name} is in ${r.city} and can’t deliver to you in ${store.user.profile.city}.</p>`}
        ${!r.isOrderable && !elsewhere && html`<p class="note warn">This restaurant isn’t taking orders right now. You can still look at the menu.</p>`}
        ${uncheckedNote(menu.restrictionNotice)}
        <div class="chips">${menu.items.some((d) => d.vegType !== 'veg') && chip('veg', 'Veg')}${chip('mild', 'Mild to medium')}${chip('cheap', 'Under ₹300')}</div>
        ${groups.length === 0
          ? html`<div class="empty"><h2>No dishes to show</h2><p>${menu.items.length ? 'Nothing matches these filters.' : 'Nothing on this menu fits your saved preferences and what you told Genie.'}</p>${menu.items.length > 0 && html`<button class="btn secondary" data-action="clear">Clear filters</button>`}</div>`
          : html`<ul class="cards two">${groups.map((g) => html`<li><article class="card dish">${dishPhoto(g.options[0].name)}<div class="card-text">
              <h3>${foodMark(g.options[0].vegType)}<span>${g.dish}</span></h3><p class="muted">${range(g.options)}</p>
              <div class="between"><p><b class="num">${g.options.length > 1 && 'from '}${rupees(g.options[0].pricePaise)}</b>${g.options.length > 1 && html`<span class="muted"> · ${plural(g.options.length, 'option')}</span>`}</p>
              <button class="btn secondary" data-action="choose" data-dish="${g.dish}" ${!canOrder && html`disabled`} aria-label="Choose ${g.dish}">Choose</button></div></div></article></li>`)}</ul>`}
        ${menu.hiddenByPreferences > 0 && html`<p class="muted note">${plural(menu.hiddenByPreferences, 'dish', 'dishes')} on this menu ${menu.hiddenByPreferences === 1 ? 'is' : 'are'} left out because of your saved preferences or what you told Genie. <a href="#/account">See saved preferences</a></p>`}
      </div><aside class="side" data-side>${sideCart()}</aside></div>
      ${count > 0 && html`<a class="cart-bar" href="#/cart"><span><b>${plural(count, 'item')} · ${rupees(store.cart.totalPaise)}</b><small>${store.cart.restaurant?.name}</small></span><b>View cart</b></a>`}`)
  }

  async function choose(dish) {
    const group = groupDishes(menu.items).find((g) => g.dish === dish)
    let chosen = group.options.find((o) => visible().some((v) => v.id === o.id)) ?? group.options[0]
    let quantity = 1
    const names = optionLabels(group.options)
    // A missing label proves nothing, so this never says that a dish is safe or suits someone.
    const labels = () => `${allergenText(chosen.allergens)}. For an allergy, ask the restaurant about traces.`
    const body = () => html`${dishPhoto(chosen.name)}<div class="chooser">
      <h2>${foodMark(chosen.vegType)}<span>${dish}</span></h2>
      <p class="muted">${labels()}</p>
      <fieldset class="options"><legend class="sr">Choose an option</legend>${group.options.map((o, i) => html`<label class="option"><input type="radio" name="option" value="${o.id}" ${o.id === chosen.id && html`checked`}>
        <span class="grow"><b>${names[i]}</b><small>${spice(o.spiceLevel)} · about ${o.etaMinutes} min · ★ ${o.rating}</small></span><span class="num">${rupees(o.pricePaise)}</span></label>`)}</fieldset>
      <div class="chooser-actions">${stepper(quantity, dish)}<button class="btn grow" data-action="add">Add · ${rupees(chosen.pricePaise * quantity)}</button></div>
      <button class="link quiet" data-action="close">Not now</button></div>`
    const refresh = (dialog) => {
      dialog.querySelector('.stepper .num').textContent = quantity
      dialog.querySelector('[data-action=add]').textContent = `Add · ${rupees(chosen.pricePaise * quantity)}`
      dialog.querySelector('.chooser > .muted').textContent = labels()
    }
    const opened = openDialog(body(), {
      className: 'sheet flush',
      actions: {
        less: (el) => { quantity = Math.max(1, quantity - 1); refresh(el.closest('dialog')) },
        more: (el) => { quantity = Math.min(50, quantity + 1); refresh(el.closest('dialog')) },
        add: (el) => busy(el, 'Adding…', async () => {
          const dialog = el.closest('dialog')
          const added = await addDish({ restaurantId: menu.restaurant.id, restaurantName: menu.restaurant.name, dishId: chosen.id, name: chosen.name, quantity })
          if (added) dialog.close()
        }),
      },
    })
    const dialog = document.querySelector('dialog[open]')
    dialog.addEventListener('change', (event) => {
      chosen = group.options.find((o) => o.id === event.target.value) ?? chosen
      refresh(dialog)
    })
    await opened
  }

  async function load() {
    error = null
    draw()
    try { menu = await backend.menu(id) } catch (failure) { error = failure }
    if (!root.isConnected) return
    draw()
    if (menu) document.title = `${menu.restaurant.name} · Twiggy Genie`
  }
  load()
  const off = [subscribe(() => root.isConnected && menu && draw()), onActions(root, {
    retry: load,
    filter: (el) => { filter[el.dataset.key] = !filter[el.dataset.key]; draw() },
    clear: () => { Object.keys(filter).forEach((key) => { filter[key] = false }); draw() },
    choose: (el) => choose(el.dataset.dish),
    less: (el) => changeQuantity(el.dataset.id, 0),
  })]
  return () => off.forEach((stop) => stop())
}
