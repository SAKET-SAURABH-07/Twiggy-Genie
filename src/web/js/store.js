// State shared between screens: who is signed in and what is in the cart. Always a copy of the server's answer.
import { backend } from './api.js'

/** `group` is undefined until the server has said whether there is one, and null when there is none. */
export const store = { user: null, cart: null, group: undefined }
/** The restaurant card opened last: what its page can show while the menu loads. */
export const lastPlace = {}
const listeners = new Set()

export function subscribe(listener) {
  listeners.add(listener)
  return () => listeners.delete(listener)
}
const notify = () => listeners.forEach((listener) => listener())

export function setUser(user) {
  store.user = user
  if (!user) Object.assign(store, { cart: null, group: undefined })
  notify()
}
let changes = 0
/** The live stream can deliver the last cart but one after a press of + has already been answered. */
const isOlder = (cart) => Boolean(cart?.cart && store.cart?.cart?.id === cart.cart.id && cart.cart.version < store.cart.cart.version)
export function setCart(cart) {
  if (isOlder(cart)) return store.cart
  changes++
  store.cart = cart
  notify()
  return cart
}
/** Asks again when the cart changed while the question was on its way: that answer may be older than what is shown. */
export async function refreshCart() {
  for (;;) {
    const asked = changes
    const cart = await backend.cart()
    if (asked === changes) return setCart(cart)
  }
}
export function setGroup(group) {
  store.group = group
  notify()
}
export const cartCount = () => (store.cart?.items ?? []).reduce((total, item) => total + item.quantity, 0)

/** Small notes kept for this tab only, such as a delivery note being typed. */
export const tabMemory = {
  get(key) { try { return sessionStorage.getItem(`twiggy.${key}`) } catch { return null } },
  set(key, value) {
    try {
      if (value) sessionStorage.setItem(`twiggy.${key}`, value)
      else sessionStorage.removeItem(`twiggy.${key}`)
    } catch { /* a convenience only */ }
  },
}
