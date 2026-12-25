// Starts the app: finds out who is signed in, draws the frame, and shows the screen for the address (#/…).
import { backend, getToken, whenSignedOut } from './api.js'
import { hideToast, html, onActions, paint, patch, toast, toastOnArrival } from './dom.js'
import { foot } from './brand.js'
import { icons, logo, thali } from './components.js'
import { STATUS } from './format.js'
import { onOrderUpdate, startLive, stopLive } from './live.js'
import { received, transition } from './motion.js'
import { followScroll } from './scroll.js'
import { cartCount, refreshCart, setGroup, setUser, store, subscribe } from './store.js'
import { account } from './screens/account.js'
import { cart } from './screens/cart.js'
import { credits } from './screens/credits.js'
import { developer } from './screens/developer.js'
import { explore } from './screens/explore.js'
import { genie } from './screens/genie.js'
import { group } from './screens/group.js'
import { orders } from './screens/orders.js'
import { restaurant } from './screens/restaurant.js'
import { review } from './screens/review.js'
import { welcome } from './screens/welcome.js'

const TABS = [
  { route: 'explore', label: 'Explore', icon: icons.explore },
  { route: 'genie', label: 'Genie', icon: icons.genie },
  { route: 'cart', label: 'Cart', icon: icons.cart },
  { route: 'orders', label: 'My Orders', short: 'Orders', icon: icons.orders },
]
/** Each screen is a function (root, { id, query }) that draws itself and may return a clean-up function. */
const SCREENS = { explore, restaurant, genie, cart, review, orders, account, welcome, developer, group, credits }
const PUBLIC = new Set(['welcome', 'developer', 'group', 'credits'])
const TAB_OF = { restaurant: 'explore', review: 'cart' }

const main = document.getElementById('main')
const header = document.getElementById('header')
const tabbar = document.getElementById('tabbar')
const footer = document.getElementById('foot')
let leave = null
let current = ''
let afterSignIn = '#/explore'

function parseAddress() {
  const [path, query = ''] = location.hash.replace(/^#\/?/, '').split('?')
  const [name, id] = path.split('/').map(decodeURIComponent)
  return { name: SCREENS[name] ? name : 'explore', id: id || null, query: new URLSearchParams(query) }
}

/** The tab before this one. From a page without a tab, the marker appears under the new tab instead of sliding to it. */
let tabNow = -1
let tabBefore = -1
/** How many dishes were in the cart when the frame was last drawn. Unknown until the cart has been read once. */
let held = null
function drawFrame() {
  const user = store.user
  const active = TAB_OF[current] ?? current
  const count = cartCount()
  document.body.classList.toggle('signed-in', Boolean(user))
  const at = TABS.findIndex((tab) => tab.route === active)
  if (at !== tabNow) { tabBefore = tabNow; tabNow = at }
  const link = (tab, label) => html`<a href="#/${tab.route}" ${tab.route === active && html`aria-current="page"`}>${tab.icon}<span>${label}</span>${
    tab.route === 'cart' && count > 0 && html`<b class="count num" data-key="${count}" aria-label="${count} in cart">${count}</b>`}</a>`
  // Updated in place, so the marker can slide from one tab to the next.
  patch(header, html`<div class="header band">
    <a class="logo" href="#/${user ? 'explore' : 'welcome'}">${logo()}</a>
    ${user && html`<nav class="tabs" aria-label="Main" data-at="${at}" data-from="${tabBefore}">${TABS.map((tab) => link(tab, tab.label))}</nav>
      <a class="where" href="#/account">${icons.pin}<span><small>Delivering to</small><span class="clip">${user.profile.deliveryAddress}, ${user.profile.city}</span></span></a>
      <a class="avatar" href="#/account" aria-label="Your account">${user.profile.name.trim()[0]?.toUpperCase()}</a>`}
  </div>`)
  Object.assign(tabbar.dataset, { at, from: tabBefore })
  patch(tabbar, user ? TABS.map((tab) => link(tab, tab.short ?? tab.label)) : '')
  // Something landed in the cart, whoever put it there.
  if (held !== null && count > held) received([...document.querySelectorAll('.count')].find((el) => el.checkVisibility()))
  held = store.cart ? count : null
}

async function show() {
  const { name, id, query } = parseAddress()
  if (!store.user && !PUBLIC.has(name)) {
    if (location.hash) afterSignIn = location.hash
    location.replace('#/welcome')
    return
  }
  if (store.user && name === 'welcome') {
    location.replace(afterSignIn)
    afterSignIn = '#/explore'
    return
  }
  leave?.()
  leave = null
  const changed = current !== ''
  current = name
  main.className = `screen-${name}`
  paint(main, '')
  drawFrame()
  window.scrollTo({ top: 0, behavior: 'instant' })
  // A screen can await data; ignore it if the customer has already gone elsewhere.
  const root = document.createElement('div')
  root.className = 'view'
  main.append(root)
  leave = SCREENS[name](root, { id, query }) ?? null
  footer.hidden = name === 'genie'
  paint(footer, footer.hidden ? '' : foot(Object.keys(SCREENS).indexOf(name), Boolean(store.user), logo(), name === 'explore'))
  const title = root.querySelector('h1')?.textContent
  document.title = title ? `${title} · Twiggy Genie` : 'Twiggy Genie'
  if (changed) main.focus({ preventScroll: true })
}

/** Opens the live stream on sign-in and closes it on sign-out. */
let liveFor = null
function followUser() {
  const id = store.user?.userId ?? null
  if (id === liveFor) return
  liveFor = id
  if (!id) return stopLive()
  startLive()
  backend.group().then((result) => setGroup(result.group ?? null), () => setGroup(store.group ?? null))
}

// Wherever the customer is, tell them when their order moves. The chat and the order page show it themselves.
onOrderUpdate(({ order }) => {
  if (order.status === 'PLACED' || current === 'genie' || location.hash.startsWith(`#/orders/${order.id}`)) return
  toast(`${order.restaurantName}: ${STATUS[order.status].title}`)
})

async function start() {
  if (getToken()) {
    try {
      setUser(await backend.me())
      await refreshCart()
    } catch (error) {
      if (error.status !== 401) {
        paint(main, html`<div class="empty" role="alert">${thali(0)}<h1>We’ll be right back</h1><p>${error.message}</p><button class="btn" data-action="reload">Try again</button></div>`)
        onActions(main, { reload: () => location.reload() })
        return
      }
    }
  }
  whenSignedOut(() => {
    setUser(null)
    if (PUBLIC.has(current)) toast('Please sign in again.')
    else toastOnArrival('Please sign in again.')
    show()
  })
  subscribe(drawFrame)
  subscribe(followUser)
  followUser()
  window.addEventListener('hashchange', () => {
    // At once, not inside the cross-fade: a message meant for the next page may already be on its way.
    hideToast()
    // Only opening a menu carries a photo across. Tabs are pressed all day, so they just change.
    if (parseAddress().name === 'restaurant') transition(show)
    else show()
  })
  document.querySelector('[data-skip]').addEventListener('click', (event) => {
    event.preventDefault()
    main.focus()
  })
  await show()
}

followScroll()
start()
