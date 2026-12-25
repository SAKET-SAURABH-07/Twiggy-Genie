// Starts the app: finds out who is signed in, draws the frame, and shows the screen for the address (#/…).
import { backend, getToken, whenSignedOut } from './api.js'
import { html, onActions, paint, toast } from './dom.js'
import { icons } from './components.js'
import { STATUS } from './format.js'
import { onOrderUpdate, startLive, stopLive } from './live.js'
import { cartCount, refreshCart, setGroup, setUser, store, subscribe } from './store.js'
import { account } from './screens/account.js'
import { cart } from './screens/cart.js'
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
  { route: 'genie', label: 'Genie Chat', short: 'Genie', icon: icons.genie },
  { route: 'cart', label: 'Cart', icon: icons.cart },
  { route: 'orders', label: 'My Orders', short: 'Orders', icon: icons.orders },
]
/** Each screen is a function (root, { id, query }) that draws itself and may return a clean-up function. */
const SCREENS = { explore, restaurant, genie, cart, review, orders, account, welcome, developer, group }
const PUBLIC = new Set(['welcome', 'developer', 'group'])
const TAB_OF = { restaurant: 'explore', review: 'cart' }

const main = document.getElementById('main')
const header = document.getElementById('header')
const tabbar = document.getElementById('tabbar')
let leave = null
let current = ''
let afterSignIn = '#/explore'

function parseAddress() {
  const [path, query = ''] = location.hash.replace(/^#\/?/, '').split('?')
  const [name, id] = path.split('/').map(decodeURIComponent)
  return { name: SCREENS[name] ? name : 'explore', id: id || null, query: new URLSearchParams(query) }
}

function drawFrame() {
  const user = store.user
  const active = TAB_OF[current] ?? current
  const count = cartCount()
  document.body.classList.toggle('signed-in', Boolean(user))
  const link = (tab, label) => html`<a href="#/${tab.route}" ${tab.route === active && html`aria-current="page"`}>${tab.icon}<span>${label}</span>${
    tab.route === 'cart' && count > 0 && html`<b class="count num" aria-label="${count} in cart">${count}</b>`}</a>`
  paint(header, html`<div class="header">
    <a class="logo" href="#/${user ? 'explore' : 'welcome'}">Twiggy <em>Genie</em></a>
    ${user && html`<nav class="tabs" aria-label="Main">${TABS.map((tab) => link(tab, tab.label))}</nav>
      <a class="where" href="#/account"><small>Delivering to</small><span>${user.profile.deliveryAddress}, ${user.profile.city}</span></a>
      <a class="avatar" href="#/account" aria-label="Your account">${user.profile.name.trim()[0]?.toUpperCase()}</a>`}
  </div>`)
  paint(tabbar, user ? TABS.map((tab) => link(tab, tab.short ?? tab.label)) : '')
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
  document.getElementById('toast').classList.remove('show')
  leave?.()
  leave = null
  const changed = current !== ''
  current = name
  main.className = `screen-${name}`
  paint(main, '')
  drawFrame()
  window.scrollTo(0, 0)
  // A screen can await data; ignore it if the customer has already gone elsewhere.
  const root = document.createElement('div')
  main.append(root)
  leave = SCREENS[name](root, { id, query }) ?? null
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
  backend.group().then((result) => setGroup(result.group), () => {})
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
        paint(main, html`<div class="empty" role="alert"><h1>We’ll be right back</h1><p>${error.message}</p><button class="btn" data-action="reload">Try again</button></div>`)
        onActions(main, { reload: () => location.reload() })
        return
      }
    }
  }
  whenSignedOut(() => {
    setUser(null)
    toast('Please sign in again.')
    show()
  })
  subscribe(drawFrame)
  subscribe(followUser)
  followUser()
  window.addEventListener('hashchange', show)
  document.querySelector('[data-skip]').addEventListener('click', (event) => {
    event.preventDefault()
    main.focus()
  })
  await show()
}

start()
