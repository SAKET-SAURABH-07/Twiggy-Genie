import { backend } from '../api.js'
import { lampScene, TAGLINE, vine } from '../brand.js'
import { addDish } from '../cart-actions.js'
import { addWord, errorState, facts, foodMark, icons, mark, rating, skeletons, thali, uncheckedNote } from '../components.js'
import { adding, busy, html, onActions, openDialog, paint, patch, within } from '../dom.js'
import { ALLERGENS, DIET_SHORT, dishParts, openText, plural, rupees, STATUS, time } from '../format.js'
import { mealName, starters } from '../ideas.js'
import { onOrderUpdate } from '../live.js'
import { calm, settle } from '../motion.js'
import { dishPhoto, photo, restaurantPhotoName } from '../photos.js'
import { lastPlace, store } from '../store.js'

const PAGE = 12
const CRAVINGS = [
  { label: 'Biryani', q: 'biryani', photo: 'chicken-biryani' },
  { label: 'Dosa', q: 'dosa', photo: 'dosa' },
  { label: 'Paneer', q: 'paneer', photo: 'paneer-curry' },
  { label: 'Chicken', q: 'chicken', photo: 'butter-chicken' },
  { label: 'Fried rice', q: 'fried rice', photo: 'fried-rice' },
  { label: 'Idli', q: 'idli', photo: 'idli' },
  { label: 'Pav bhaji', q: 'pav bhaji', photo: 'pav-bhaji' },
  { label: 'Dal', q: 'dal', photo: 'dal' },
  { label: 'Salad', q: 'salad', photo: 'salad' },
]
const SORTS = { recommended: 'Best match', eta: 'Fastest', price_low: 'Lowest price', rating: 'Top rated' }
// Kept while the app is open, so going into a restaurant and back does not reset the list.
const filters = { q: '', openNow: true, minRating: '', vegOnly: false, maxDishPrice: '', maxEtaMinutes: '', sort: 'recommended' }

/** Each part of the page makes one entrance while the app is open. Coming back from a menu is not an arrival. */
const arrived = new Set()
function arrive(part, nodes, options) {
  if (nodes.length === 0 || arrived.has(part)) return
  arrived.add(part)
  settle(nodes, { rise: 6, time: 200, ...options })
}

export function explore(root) {
  const { profile } = store.user
  let shown = PAGE
  let result = null
  let error = null
  let latest = 0
  let waiting = false
  let listed = false
  /** What the list on the page answers. It follows the filters only when their answer has arrived. */
  let asked = filters

  const fits = [DIET_SHORT[profile.dietaryPreference], ...profile.allergens.map((a) => `no ${ALLERGENS[a].toLowerCase()}`)].join(', ')
  paint(root, html`
    <section class="hero band"><div class="hero-in"><div>
      <h1>${mealName()} in ${profile.city}</h1>
      <p class="lead">Search for a dish, or tell Genie what you feel like.</p>
      <form class="search" data-submit="search" role="search">${icons.explore}
        <input name="q" type="search" aria-label="Search a dish or restaurant" placeholder="Dish or restaurant" maxlength="100" enterkeyhint="search" value="${filters.q}">
        <button class="btn">Search</button></form>
      <p class="ask"><span>${mark()} Ask Genie:</span>${starters(null).slice(0, 2).map((s) => html`<a href="#/genie?ask=${encodeURIComponent(s)}">${s}</a>`)}</p></div>
      ${thali()}</div></section>
    <div class="page">
      <p class="fits"><span>Your saved preferences: <b>${fits}</b>. Anything you told Genie to avoid is left out too.</span><a href="#/account">Change preferences</a></p>
      <div class="today"><div data-live></div><div data-usual></div></div>
      <div class="cravings" data-cravings>${Array.from({ length: 7 }, () => html`<div class="craving-wait" aria-hidden="true"><div class="skeleton"></div><span><b>&nbsp;</b><small>&nbsp;</small></span></div>`)}</div>
      <div data-now></div>
      ${vine()}
      <div data-results></div><p class="sr" role="status" data-count></p>
    </div>
    <section class="wish band"><div class="wish-in"><div class="wish-text"><h2>${TAGLINE}</h2>
      <p class="lead">Say it the way you’d say it to a friend. Genie looks through the menus, fills your cart and waits for your yes.</p>
      <ul class="wishes">${starters(null).slice(2).map((s) => html`<li><a href="#/genie?ask=${encodeURIComponent(s)}">${s}</a></li>`)}</ul>
      <a class="btn big" href="#/genie">Talk to Genie</a></div>${lampScene()}</div></section>`)
  const results = root.querySelector('[data-results]')
  const at = (name) => root.querySelector(`[data-${name}]`)

  const chip = (on, action, label, icon = '') => html`<button class="chip" data-action="${action}" aria-pressed="${on ? 'true' : 'false'}">${icon}${label}</button>`
  /** One chip for each choice made in the dialog, which takes it away again. */
  const chosen = () => [
    ['maxDishPrice', '', filters.maxDishPrice && `Under ₹${filters.maxDishPrice}`], ['maxEtaMinutes', '', filters.maxEtaMinutes && `Within ${filters.maxEtaMinutes} min`],
    ['sort', 'recommended', filters.sort !== 'recommended' && SORTS[filters.sort]],
  ].filter(([, , label]) => label).map(([key, reset, label]) => html`<button class="chip" data-key="${key}" data-action="drop" data-reset="${reset}" aria-label="Remove ${label}">${label}${icons.close}</button>`)
  const card = (r) => html`<li data-key="${r.id}"><a class="card ${!r.isOrderable && 'closed'}" href="#/restaurant/${r.id}" data-action="visit" data-id="${r.id}">
    <div class="veil">${photo(restaurantPhotoName(r), 'ph')}</div><div class="card-text">
      <div class="between"><h3>${r.name}</h3>${rating(r.rating)}</div>
      <div class="muted">${facts(!r.isOrderable ? html`<span class="shut">${openText(r)}</span>` : r.estimatedEtaMinutes && html`<span class="when">${icons.clock}From about ${r.estimatedEtaMinutes} min</span>`, r.cuisine, '₹'.repeat(r.priceBand), r.isOrderable && openText(r))}</div>
      <ul class="mini">${(r.matchingDishes ?? []).slice(0, 2).map((d) => html`<li>${foodMark(d.vegType)}<span class="grow clip">${dishParts(d.name).dish}</span><span class="num">${rupees(d.pricePaise)}</span></li>`)}</ul>
    </div></a></li>`

  function draw() {
    const { q, openNow } = result ? asked : filters
    const heading = q ? `Results for “${q}”` : openNow ? `Open now in ${profile.city}` : `Restaurants in ${profile.city}`
    const list = result?.restaurants ?? []
    results.setAttribute('aria-busy', String(waiting))
    const fresh = patch(results, html`
      <div class="list-head"><h2>${heading}</h2><div class="chips">
        ${filters.q && html`<button class="chip" data-key="q" data-action="clear-search">Clear search${icons.close}</button>`}
        ${chip(filters.openNow, 'open', 'Open now')}${chip(filters.minRating === '4', 'rated', 'Rated 4.0+')}
        ${profile.dietaryPreference !== 'veg' && profile.dietaryPreference !== 'jain' && chip(filters.vegOnly, 'veg', 'Veg dishes')}
        ${chosen()}<button class="chip" data-key="more" data-action="more">${icons.sliders}Price, time and order</button></div></div>
      ${uncheckedNote(result?.restrictionNotice)}
      ${error ? errorState(error) : !result ? skeletons(6, 'cards') : list.length === 0
        ? html`<div class="empty">${lampScene()}<h2>Nothing matches that here</h2>
            <p>${result.closedMatches?.length ? `${result.closedMatches[0].name} is closed right now.` : `No dish in ${profile.city} fits this search, your saved preferences and what you told Genie${openNow ? ' among the restaurants open right now. Turn off “Open now” to see the rest' : ''}.`}</p>
            <div class="empty-actions"><button class="btn" data-action="reset">Clear search and filters</button><a class="btn accent" href="#/genie">Ask Genie for ideas</a></div></div>`
        : html`<ul class="cards">${list.map(card)}</ul>
            <p class="muted centre">Showing ${list.length} of ${plural(result.total, 'restaurant')}</p>
            ${result.hasMore && html`<p class="centre"><button class="btn secondary" data-action="show-more">Show more</button></p>`}`}`)
    // Restaurants that stay in the list keep still; only the ones that are new to it settle in.
    const cards = within(fresh, '.cards > li')
    if (cards.length === 0) return
    if (listed) settle(cards)
    else arrive('results', cards, { step: 30 })
    listed = true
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
    const wanted = { ...filters }
    error = null
    waiting = true
    if (!keep) shown = PAGE
    // The list on the page stays, dimmed, until the new one is here. Placeholders are only for a page with nothing yet.
    draw()
    try {
      const answer = await backend.restaurants(params(shown))
      // A slower, older answer must not replace a newer one.
      if (mine !== latest) return
      result = answer
      asked = wanted
    } catch (failure) {
      if (mine !== latest) return
      error = failure
      result = null
    }
    waiting = false
    if (!root.isConnected) return
    draw()
    at('count').textContent = result ? `${plural(result.total, 'restaurant')} found` : ''
  }
  async function loadCravings() {
    const counted = await Promise.all(CRAVINGS.map(async (c) => ({
      ...c, total: (await backend.restaurants({ city: profile.city, dishQuery: c.q, openNow: 'true', limit: 1 }).catch(() => ({ total: 0 }))).total,
    })))
    // Only offer what this customer can actually order here, now.
    const cravings = counted.filter((c) => c.total > 0).slice(0, 7)
    const box = at('cravings')
    if (box) paint(box, cravings.length === 0 ? html`<span class="none"></span>` : cravings.map((c) => html`<button class="craving" data-action="craving" data-q="${c.q}">${photo(c.photo, 'ph', { small: true })}<span><b>${c.label}</b><small>${plural(c.total, 'place')}</small></span></button>`))
    if (box) arrive('cravings', [box])
  }
  /** The customer's usual, and dishes that suit the hour and the weather. Extra: the page is complete without it. */
  async function loadNow() {
    const ideas = await backend.suggestions().catch(() => null)
    if (!ideas || !root.isConnected) return
    const { usual, now } = ideas
    const add = (d, quantity, label) => html`<button class="btn secondary adder" data-action="add" data-dish="${d.id}" data-name="${d.name}" data-quantity="${quantity}" data-restaurant="${d.restaurantId}" data-place="${d.restaurantName}" aria-label="Add ${d.name} from ${d.restaurantName}">${addWord(label)}</button>`
    const usualDish = usual?.restaurant.isOrderable ? usual.dishes[0] : null
    if (usualDish) paint(at('usual'), html`<section class="usual">${dishPhoto(usualDish.name)}<div class="grow"><h2>Your usual?</h2><p class="muted">${usualDish.quantity} × ${dishParts(usualDish.name).dish} from ${usual.restaurant.name}</p></div>
        ${add({ ...usualDish, restaurantId: usual.restaurant.id, restaurantName: usual.restaurant.name }, usualDish.quantity, 'Add to cart')}</section>`)
    if (usualDish) arrive('usual', [at('usual')])
    if (now.dishes.length > 0) paint(at('now'), html`<section class="section"><h2>${now.headline}</h2><ul class="now-list">${now.dishes.map((d) => html`<li class="suggestion">${dishPhoto(d.name)}<div class="grow"><b>${foodMark(d.vegType)}<span>${dishParts(d.name).dish}</span></b>
        <small>${facts(d.restaurantName, `about ${d.etaMinutes} min`)}</small></div><span class="price-text">${rupees(d.pricePaise)}</span>${add(d, 1, 'Add')}</li>`)}</ul></section>`)
    arrive('now', [...at('now').querySelectorAll('li')], { step: 25 })
  }
  /** An order that is still on its way is the first thing someone comes back for. */
  async function loadLive() {
    const list = (await backend.orders().catch(() => null))?.orders
    if (!list || !root.isConnected) return
    const order = list.find((o) => !['DELIVERED', 'CANCELLED'].includes(o.status))
    const fresh = patch(at('live'), order && html`<a class="live-order" href="#/orders/${order.id}"><span class="grow"><b data-key="${order.status}">${STATUS[order.status].title}</b><small class="clip">${order.restaurantName}</small></span>${order.estimatedDeliveryAt && html`<span class="around"><small>Around</small><b class="num">${time(order.estimatedDeliveryAt)}</b></span>`}${icons.next}</a>`)
    arrive('live', within(fresh, '.live-order'))
  }
  const setSearch = (q) => {
    filters.q = q.trim()
    root.querySelector('input[name=q]').value = filters.q
    load()
  }
  const showResults = () => results.scrollIntoView({ block: 'start', behavior: calm() ? 'auto' : 'smooth' })
  load()
  loadCravings()
  loadNow()
  loadLive()

  const stops = [onOrderUpdate(loadLive), onActions(root, {
    search: (form) => { setSearch(new FormData(form).get('q')); showResults() },
    // Remembered so that the restaurant's page can open with its name and photo at once.
    visit: (el) => {
      const r = result.restaurants.find((place) => place.id === el.dataset.id)
      Object.assign(lastPlace, { ...r, photo: restaurantPhotoName(r) })
      root.querySelectorAll('.card .ph').forEach((img) => { img.style.viewTransitionName = '' })
      const picture = el.querySelector('.ph')
      if (picture) picture.style.viewTransitionName = 'place-photo'
    },
    add: (el) => adding(el, () => addDish({ restaurantId: el.dataset.restaurant, restaurantName: el.dataset.place, dishId: el.dataset.dish, name: el.dataset.name, quantity: Number(el.dataset.quantity) })),
    craving: (el) => { setSearch(el.dataset.q); showResults() },
    'clear-search': () => setSearch(''),
    open: () => { filters.openNow = !filters.openNow; load() },
    rated: () => { filters.minRating = filters.minRating ? '' : '4'; load() },
    veg: () => { filters.vegOnly = !filters.vegOnly; load() },
    drop: (el) => { filters[el.dataset.key] = el.dataset.reset; load() },
    'show-more': (el) => busy(el, 'Loading…', () => { shown += PAGE; return load({ keep: true }) }),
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
  })]
  return () => stops.forEach((stop) => stop())
}
