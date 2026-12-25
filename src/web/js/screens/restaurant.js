import { backend } from '../api.js'
import { addDish } from '../cart-actions.js'
import { cartBill, errorState, facts, foodMark, icons, mark, price, rating, skeletons, stepper, uncheckedNote } from '../components.js'
import { busy, html, onActions, openDialog, patch, within } from '../dom.js'
import { allergenText, dishParts, openText, optionLabels, plural, rupees, spice } from '../format.js'
import { settle } from '../motion.js'
import { dishPhoto, photo, restaurantPhotoName } from '../photos.js'
import { cartCount, lastPlace, store, subscribe } from '../store.js'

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
  let listed = false
  const filter = { veg: false, mild: false, cheap: false }

  function visible() {
    return menu.items.filter((d) => (!filter.veg || d.vegType === 'veg') && (!filter.mild || d.spiceLevel <= 2) && (!filter.cheap || d.pricePaise < 30_000))
  }
  const range = (options) => {
    const levels = options.map((o) => o.spiceLevel)
    const [low, high] = [Math.min(...levels), Math.max(...levels)]
    return low === high ? spice(low) : `${spice(low)} to ${spice(high).toLowerCase()}`
  }
  const heat = (options) => html`<span class="heat" aria-hidden="true">${[1, 2, 3, 4, 5].map((n) => html`<i class="${n <= Math.max(...options.map((o) => o.spiceLevel)) && 'on'}"></i>`)}</span>`
  const inCart = (dish) => (store.cart?.restaurant?.id === id ? store.cart.items : []).reduce((n, i) => n + (dishParts(i.name).dish === dish ? i.quantity : 0), 0)
  const head = (r, picture, facts) => html`<section class="place band">${photo(picture, 'place-photo', { eager: true })}<div class="place-text">
      <a class="crumb" href="#/explore">${icons.back}Explore</a><h1>${r.name}</h1><ul class="facts">${facts}</ul></div></section>`
  const sideCart = () => {
    const cart = store.cart
    if (!cart?.items.length) return html`<div class="bill"><h2>Your cart</h2><p class="bill-note">Empty for now. Dishes you add appear here.</p></div>`
    return cartBill(cart, 'Your cart', cart.restaurant?.name, html`<a class="btn wide" href="#/cart">View cart</a>`)
  }

  function draw() {
    if (error) return patch(root, html`<div class="page"><h1 class="sr">Restaurant</h1>${errorState(error)}<p class="centre"><a href="#/explore">Back to Explore</a></p></div>`)
    if (!menu) {
      // The card that was just opened already said this much.
      const known = lastPlace.id === id && lastPlace
      return patch(root, html`${known ? head(known, known.photo, html`<li>${known.cuisine}</li><li>${openText(known)}</li>`) : html`<section class="place band"><div class="place-text"><h1 class="sr">Opening the menu</h1></div></section>`}
        <div class="page with-side"><div><div class="toolbar"><h2>Menu</h2></div>${skeletons(6, 'cards two')}</div><aside class="side" data-side>${sideCart()}</aside></div>`)
    }
    const r = menu.restaurant
    const groups = groupDishes(visible())
    const chip = (key, label) => html`<button class="chip" data-action="filter" data-key="${key}" aria-pressed="${filter[key] ? 'true' : 'false'}">${label}</button>`
    const count = cartCount()
    const elsewhere = r.city !== store.user.profile.city
    const canOrder = r.isOrderable && !elsewhere
    const picture = lastPlace.id === id ? lastPlace.photo : restaurantPhotoName({ ...r, matchingDishes: menu.items })
    const fresh = patch(root, html`
      ${head(r, picture, html`<li>${rating(r.rating)}</li>${!elsewhere && r.estimatedEtaMinutes && html`<li>${icons.clock}From about ${r.estimatedEtaMinutes} min</li>`}<li>${r.cuisine}</li><li>${'₹'.repeat(r.priceBand)}</li><li>${openText(r)}</li>`)}
      <div class="page with-side"><div>
        ${elsewhere && html`<p class="note warn" data-key="elsewhere">${r.name} is in ${r.city} and can’t deliver to you in ${store.user.profile.city}.</p>`}
        ${!r.isOrderable && !elsewhere && html`<p class="note warn" data-key="shut">This restaurant isn’t taking orders right now. You can still look at the menu.</p>`}
        ${uncheckedNote(menu.restrictionNotice)}
        <div class="toolbar"><h2>Menu</h2><div class="chips">${menu.items.some((d) => d.vegType !== 'veg') && chip('veg', 'Veg')}${chip('mild', 'Mild to medium')}${chip('cheap', 'Under ₹300')}</div></div>
        ${groups.length === 0
          ? html`<div class="empty"><h2>No dishes to show</h2><p>${menu.items.length ? 'Nothing matches these filters.' : 'Nothing on this menu fits your saved preferences and what you told Genie.'}</p>${menu.items.length > 0 && html`<button class="btn secondary" data-action="clear">Clear filters</button>`}</div>`
          : html`<ul class="cards two">${groups.map((g) => {
            const added = inCart(g.dish)
            return html`<li data-key="${g.dish}"><article class="card dish"><div class="dish-text">${foodMark(g.options[0].vegType)}
              <h3>${g.dish}</h3><p class="muted small">${heat(g.options)}${range(g.options)}</p>
              ${added > 0 && html`<span class="in-cart" data-key="${added}">${icons.check}${added} in your cart</span>`}
              <p class="price"><b class="num">${g.options.length > 1 && 'from '}${rupees(g.options[0].pricePaise)}</b>${g.options.length > 1 && html`<span class="muted small">${plural(g.options.length, 'option')}</span>`}</p></div>
              <div class="dish-side">${dishPhoto(g.options[0].name)}<button class="btn secondary" data-action="choose" data-dish="${g.dish}" ${!canOrder && html`disabled`} aria-label="Choose ${g.dish}">Choose</button></div></article></li>`
          })}</ul>`}
        ${menu.hiddenByPreferences > 0 && html`<p class="muted note" data-key="hidden">${plural(menu.hiddenByPreferences, 'dish', 'dishes')} on this menu ${menu.hiddenByPreferences === 1 ? 'is' : 'are'} left out because of your saved preferences or what you told Genie. <a href="#/account">See saved preferences</a></p>`}
        ${canOrder && groups.length > 0 && html`<a class="ask-here" href="#/genie?ask=${encodeURIComponent(`What’s good at ${r.name}?`)}">${mark()}<span><b>Can’t decide?</b> Ask Genie what’s good at ${r.name}</span>${icons.next}</a>`}
      </div><aside class="side" data-side>${sideCart()}</aside></div>
      ${count > 0 && html`<a class="cart-bar" href="#/cart"><span><b>${plural(count, 'item')}, ${price(store.cart.totalPaise)}</b><small>${store.cart.restaurant?.name}</small></span><b>View cart${icons.next}</b></a>`}`)
    // The menu arrives once. After that only dishes a filter brings back settle in; the others keep still.
    const dishes = within(fresh, '.cards.two > li').slice(0, 12)
    if (dishes.length === 0) return
    settle(dishes, listed ? { time: 140 } : { rise: 6, time: 200, step: 30 })
    listed = true
  }

  async function choose(dish) {
    const group = groupDishes(menu.items).find((g) => g.dish === dish)
    let chosen = group.options.find((o) => visible().some((v) => v.id === o.id)) ?? group.options[0]
    let quantity = 1
    const names = optionLabels(group.options)
    // A missing label proves nothing, so this never says that a dish is safe or suits someone.
    const labels = () => `${allergenText(chosen.allergens)}. For an allergy, ask the restaurant about traces.`
    const actions = () => html`${stepper(quantity, dish)}<button class="btn grow" data-action="add"><span>Add<span class="sr"> · </span></span><span>${price(chosen.pricePaise * quantity)}</span></button>`
    const body = () => html`<div class="chooser-photo">${dishPhoto(chosen.name, { small: false })}<button class="icon-btn" data-action="close" aria-label="Close">${icons.close}</button></div><div class="chooser">
      <h2>${foodMark(chosen.vegType)}<span>${dish}</span></h2>
      <p class="muted" id="dish-labels" aria-live="polite" data-labels>${labels()}</p>
      <fieldset class="options" aria-describedby="dish-labels"><legend class="sr">Choose an option</legend>${group.options.map((o, i) => html`<label class="option"><input type="radio" name="option" value="${o.id}" ${o.id === chosen.id && html`checked autofocus`}>
        <span class="grow"><b>${names[i]}</b><small>${facts(spice(o.spiceLevel), `about ${o.etaMinutes} min`, rating(o.rating))}</small></span><span class="num">${rupees(o.pricePaise)}</span></label>`)}</fieldset>
      <div class="chooser-actions">${actions()}</div></div>`
    const refresh = (dialog) => {
      patch(dialog.querySelector('.chooser-actions'), actions())
      dialog.querySelector('[data-labels]').textContent = labels()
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
  const off = [subscribe(() => root.isConnected && store.user && menu && draw()), onActions(root, {
    retry: load,
    filter: (el) => { filter[el.dataset.key] = !filter[el.dataset.key]; draw() },
    clear: () => { Object.keys(filter).forEach((key) => { filter[key] = false }); draw() },
    choose: (el) => choose(el.dataset.dish),
  })]
  return () => off.forEach((stop) => stop())
}
