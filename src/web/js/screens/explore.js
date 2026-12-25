import { backend } from '../api.js'
import { addDish } from '../cart-actions.js'
import { errorState, foodMark, skeletons, uncheckedNote } from '../components.js'
import { busy, html, onActions, openDialog, paint } from '../dom.js'
import { ALLERGENS, DIET_SHORT, dishParts, openText, plural, rupees } from '../format.js'
import { dishPhoto, photo, restaurantPhoto } from '../photos.js'
import { store } from '../store.js'

const PAGE = 12
const CRAVINGS = [
  { label: 'Biryani', q: 'biryani', photo: 'veg-biryani' },
  { label: 'Dosa', q: 'dosa', photo: 'dosa' },
  { label: 'Paneer', q: 'paneer', photo: 'paneer-curry' },
  { label: 'Chicken', q: 'chicken', photo: 'chicken-curry' },
  { label: 'Fried rice', q: 'fried rice', photo: 'fried-rice' },
  { label: 'Idli', q: 'idli', photo: 'idli' },
  { label: 'Pav bhaji', q: 'pav bhaji', photo: 'pav-bhaji' },
  { label: 'Dal', q: 'dal', photo: 'dal' },
  { label: 'Salad', q: 'salad', photo: 'salad' },
]
const SORTS = { recommended: 'Best match', eta: 'Fastest', price_low: 'Lowest price', rating: 'Top rated' }
// Kept while the app is open, so going into a restaurant and back does not reset the list.
const filters = { q: '', openNow: true, minRating: '', vegOnly: false, maxDishPrice: '', maxEtaMinutes: '', sort: 'recommended' }

function mealName() {
  const hour = Number(new Date().toLocaleString('en-GB', { hour: '2-digit', hour12: false, timeZone: 'Asia/Kolkata' })) % 24
  return hour < 11 ? 'Breakfast' : hour < 16 ? 'Lunch' : hour < 19 ? 'Something' : 'Dinner'
}

export function explore(root) {
  const { profile } = store.user
  let shown = PAGE
  let result = null
  let error = null
  let cravings = null
  let latest = 0

  const fits = [DIET_SHORT[profile.dietaryPreference], ...profile.allergens.map((a) => `no ${ALLERGENS[a].toLowerCase()}`)].join(', ')
  paint(root, html`
    <section class="hero">${photo('thali-dark', 'hero-photo', true)}<div class="hero-text">
      <h1>${mealName()} in ${profile.city}, chosen well</h1>
      <form class="search" data-submit="search" role="search">
        <input name="q" type="search" aria-label="Search a dish or restaurant" placeholder="Search a dish or restaurant" maxlength="100" value="${filters.q}">
        <button class="btn">Search</button></form>
      <p>Not sure yet? <a href="#/genie">Describe it to Genie</a></p></div></section>
    <div class="page">
      <p class="fits"><span>Your saved preferences: <b>${fits}</b>. Anything you told Genie to avoid is left out too.</span><a href="#/account">Change preferences</a></p>
      <div data-now></div>
      <div class="cravings" data-cravings></div>
      <div data-results aria-live="polite"></div>
    </div>`)
  const results = root.querySelector('[data-results]')

  const chip = (on, action, label) => html`<button class="chip" data-action="${action}" aria-pressed="${on ? 'true' : 'false'}">${label}</button>`
  const card = (r) => html`<li><a class="card ${!r.isOrderable && 'closed'}" href="#/restaurant/${r.id}">
    ${restaurantPhoto(r)}<div class="card-text">
      <div class="between"><h3>${r.name}</h3><b class="num" aria-label="Rated ${r.rating} out of 5">★ ${r.rating}</b></div>
      <p class="muted">${r.cuisine} · ${'₹'.repeat(r.priceBand)} · ${openText(r)}</p>
      <ul class="mini">${(r.matchingDishes ?? []).slice(0, 2).map((d) => html`<li>${foodMark(d.vegType)}<span class="grow">${dishParts(d.name).dish}</span><span class="num">${rupees(d.pricePaise)}</span></li>`)}</ul>
      ${r.estimatedEtaMinutes && html`<p class="muted small">From about ${r.estimatedEtaMinutes} min</p>`}
    </div></a></li>`

  function draw() {
    const heading = filters.q ? `Results for “${filters.q}”` : filters.openNow ? `Open now in ${profile.city}` : `Restaurants in ${profile.city}`
    const list = result?.restaurants ?? []
    paint(results, html`
      <div class="list-head"><h2>${heading}</h2><div class="chips">
        ${filters.q && html`<button class="chip" data-action="clear-search">Clear search ✕</button>`}
        ${chip(filters.openNow, 'open', 'Open now')}${chip(filters.minRating === '4', 'rated', 'Rated 4.0+')}
        ${profile.dietaryPreference !== 'veg' && profile.dietaryPreference !== 'jain' && chip(filters.vegOnly, 'veg', 'Veg dishes')}
        ${chip(filters.maxDishPrice || filters.maxEtaMinutes || filters.sort !== 'recommended', 'more', 'Price, time and order')}</div></div>
      ${uncheckedNote(result?.restrictionNotice)}
      ${error ? errorState(error) : !result ? skeletons(6, 'cards') : list.length === 0
        ? html`<div class="empty"><h2>Nothing matches that here</h2>
            <p>${result.closedMatches?.length ? `${result.closedMatches[0].name} is closed right now.` : `No dish in ${profile.city} fits this search, your saved preferences and what you told Genie.`}</p>
            <button class="btn" data-action="reset">Clear search and filters</button><a class="btn secondary" href="#/genie">Ask Genie for ideas</a></div>`
        : html`<ul class="cards">${list.map(card)}</ul>
            <p class="muted centre">Showing ${list.length} of ${plural(result.total, 'restaurant')}</p>
            ${result.hasMore && html`<p class="centre"><button class="btn secondary" data-action="show-more">Show more</button></p>`}`}`)
  }

  const params = (limit) => {
    const { openNow, vegOnly, ...rest } = filters
    return {
      city: profile.city, limit, ...(openNow ? { openNow: 'true' } : {}), ...(vegOnly ? { vegOnly: 'true' } : {}),
      ...Object.fromEntries(Object.entries(rest).filter(([, value]) => value)),
    }
  }
  async function load({ keep = false } = {}) {
    const mine = ++latest
    error = null
    if (!keep) { result = null; shown = PAGE }
    draw()
    try {
      const answer = await backend.restaurants(params(shown))
      // A slower, older answer must not replace a newer one.
      if (mine !== latest) return
      result = answer
    } catch (failure) {
      if (mine !== latest) return
      error = failure
    }
    draw()
  }
  async function loadCravings() {
    const counted = await Promise.all(CRAVINGS.map(async (c) => ({
      ...c, total: (await backend.restaurants({ city: profile.city, dishQuery: c.q, openNow: 'true', limit: 1 }).catch(() => ({ total: 0 }))).total,
    })))
    // Only offer what this customer can actually order here, now.
    cravings = counted.filter((c) => c.total > 0).slice(0, 4)
    const box = root.querySelector('[data-cravings]')
    if (box) paint(box, cravings.length === 0 ? html`<span class="none"></span>` : cravings.map((c) => html`<button class="craving" data-action="craving" data-q="${c.q}">${photo(c.photo, 'ph')}<span class="craving-label"><b>${c.label}</b><small>${plural(c.total, 'place')}</small></span></button>`))
  }
  /** The customer's usual, and dishes that suit the hour and the weather. Extra: the page is complete without it. */
  async function loadNow() {
    const ideas = await backend.suggestions().catch(() => null)
    const box = root.querySelector('[data-now]')
    if (!ideas || !box) return
    const { usual, now } = ideas
    const add = (d, quantity, label) => html`<button class="btn secondary" data-action="add" data-dish="${d.id}" data-name="${d.name}" data-quantity="${quantity}" data-restaurant="${d.restaurantId}" data-place="${d.restaurantName}" aria-label="Add ${d.name} from ${d.restaurantName}">${label}</button>`
    const usualDish = usual?.restaurant.isOrderable ? usual.dishes[0] : null
    paint(box, html`${usualDish && html`<section class="usual"><div class="grow"><h2>Your usual?</h2><p>${usualDish.quantity} × ${dishParts(usualDish.name).dish} from ${usual.restaurant.name}</p></div>
        ${add({ ...usualDish, restaurantId: usual.restaurant.id, restaurantName: usual.restaurant.name }, usualDish.quantity, 'Add to cart')}</section>`}
      ${now.dishes.length > 0 && html`<section class="now"><h2>${now.headline}</h2><ul class="now-list">${now.dishes.map((d) => html`<li class="card suggestion">${dishPhoto(d.name)}<div class="grow"><b>${foodMark(d.vegType)}<span>${dishParts(d.name).dish}</span></b>
        <small>${d.restaurantName}<br>${rupees(d.pricePaise)} · about ${d.etaMinutes} min</small></div>${add(d, 1, 'Add')}</li>`)}</ul></section>`}`)
  }
  const setSearch = (q) => {
    filters.q = q.trim()
    root.querySelector('input[name=q]').value = filters.q
    load()
  }
  load()
  loadCravings()
  loadNow()

  return onActions(root, {
    search: (form) => setSearch(new FormData(form).get('q')),
    add: (el) => busy(el, 'Adding…', () => addDish({ restaurantId: el.dataset.restaurant, restaurantName: el.dataset.place, dishId: el.dataset.dish, name: el.dataset.name, quantity: Number(el.dataset.quantity) })),
    craving: (el) => { setSearch(el.dataset.q); results.scrollIntoView({ block: 'start' }) },
    'clear-search': () => setSearch(''),
    open: () => { filters.openNow = !filters.openNow; load() },
    rated: () => { filters.minRating = filters.minRating ? '' : '4'; load() },
    veg: () => { filters.vegOnly = !filters.vegOnly; load() },
    'show-more': () => { shown += PAGE; load({ keep: true }) },
    retry: () => load(),
    reset: () => { Object.assign(filters, { openNow: false, minRating: '', vegOnly: false, maxDishPrice: '', maxEtaMinutes: '', sort: 'recommended' }); setSearch('') },
    more: async () => {
      const pick = (name, value, label) => html`<label class="choice"><input type="radio" name="${name}" value="${value}" ${String(filters[name]) === value && html`checked`}><span>${label}</span></label>`
      await openDialog(html`<form data-submit="apply" class="stack"><h2>Price, time and order</h2>
        <fieldset class="choices"><legend>Dish price</legend>${pick('maxDishPrice', '', 'Any')}${pick('maxDishPrice', '150', 'Under ₹150')}${pick('maxDishPrice', '300', 'Under ₹300')}</fieldset>
        <fieldset class="choices"><legend>Delivery time</legend>${pick('maxEtaMinutes', '', 'Any')}${pick('maxEtaMinutes', '30', 'Within 30 min')}${pick('maxEtaMinutes', '45', 'Within 45 min')}</fieldset>
        <fieldset class="choices"><legend>Sort by</legend>${Object.entries(SORTS).map(([value, label]) => pick('sort', value, label))}</fieldset>
        <p class="muted small">Your saved diet and allergens always apply, and so does what you told Genie to avoid.</p><button class="btn wide">Show restaurants</button></form>`, {
        className: 'sheet',
        actions: { apply: (form) => { Object.assign(filters, Object.fromEntries(new FormData(form))); form.closest('dialog').close(); load() } },
      })
    },
  })
}
