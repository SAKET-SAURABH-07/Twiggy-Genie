// Adding to the cart happens from several screens, so the "different restaurant" question lives here.
import { backend } from './api.js'
import { html, openDialog, toast } from './dom.js'
import { dishParts } from './format.js'
import { refreshCart, setCart, store } from './store.js'

/** Returns the new cart, or null when nothing was added. */
export async function addDish({ restaurantId, restaurantName, dishId, name, quantity = 1 }) {
  try {
    const cart = setCart(await backend.addToCart(restaurantId, dishId, quantity))
    toast(`${dishParts(name).dish} added to your cart`, 'success')
    return cart
  } catch (error) {
    if (error.code !== 'CART_RESTAURANT_MISMATCH') {
      toast(error.message, 'error')
      return null
    }
    const choice = await openDialog(html`
      <h2>Start a new cart?</h2>
      <p>Your cart has dishes from ${store.cart?.restaurant?.name ?? 'another restaurant'}. An order can only come from one restaurant.</p>
      <div class="dialog-actions">
        <button class="btn danger" data-action="close" data-value="switch">Clear cart and add from ${restaurantName}</button>
        <button class="btn secondary" data-action="close">Keep this cart</button>
      </div>`)
    if (choice !== 'switch') return null
    try {
      setCart(await backend.clearCart())
      const cart = setCart(await backend.addToCart(restaurantId, dishId, quantity))
      toast(`New cart started at ${restaurantName}`, 'success')
      return cart
    } catch (failure) {
      toast(failure.message, 'error')
      return null
    }
  }
}

/** The server's answer about one dish. Any other error is a problem with the request, not with the dish. */
const DISH_REFUSED = new Set(['DISH_NOT_FOUND', 'DIETARY_VIOLATION', 'ALLERGEN_VIOLATION'])

/** Makes the cart hold these dishes and nothing else. Returns the ones the server refused; `onChange` runs before the first change. */
async function fillCart(restaurantId, items, onChange) {
  await refreshCart()
  const refused = []
  let wanted = items
  if (store.cart.items.length && store.cart.restaurant.id !== restaurantId) {
    // The server checks a dish before it objects to the other restaurant. So asking first shows, with the old
    // cart untouched, whether the server is answering and which dishes it would take.
    wanted = []
    for (const item of items) {
      try {
        const cart = await backend.addToCart(restaurantId, item.dishId, item.quantity)
        onChange()
        setCart(cart)
        wanted.push(item)
      } catch (error) {
        if (error.code === 'CART_RESTAURANT_MISMATCH') wanted.push(item)
        else if (DISH_REFUSED.has(error.code)) refused.push(item)
        else throw error
      }
    }
    if (wanted.length === 0) return refused
    onChange()
    setCart(await backend.clearCart())
  }
  const taken = new Set()
  for (const item of wanted) {
    const existing = store.cart.items.find((i) => i.dishId === item.dishId)
    try {
      if (existing?.quantity !== item.quantity) {
        onChange()
        setCart(await (existing ? backend.setQuantity(item.dishId, item.quantity) : backend.addToCart(restaurantId, item.dishId, item.quantity)))
      }
      taken.add(item.dishId)
    } catch (error) {
      if (!DISH_REFUSED.has(error.code)) throw error
      refused.push(item)
    }
  }
  // Old dishes go last, so nothing is lost while the new ones may still fail.
  if (taken.size > 0) for (const { dishId } of store.cart.items.filter((i) => !taken.has(i.dishId))) setCart(await backend.removeItem(dishId))
  return refused
}

/** Puts an earlier cart back after a failure. A short outage often passes, so it tries a few times. */
async function restoreCart(before) {
  for (const wait of [0, 800, 2000]) {
    await new Promise((resolve) => setTimeout(resolve, wait))
    try {
      if (before.items.length) return (await fillCart(before.restaurant.id, before.items, () => {})).length === 0
      setCart(await backend.clearCart())
      return true
    } catch { /* tried again, then reported */ }
  }
  return false
}

/**
 * Replaces the whole cart, for "Order again". Returns the dishes the server refused; when it refused them all, the
 * cart is unchanged. On any other failure it throws, with `cartKept` saying whether the earlier cart is still there.
 */
export async function replaceCart(restaurantId, items) {
  let before
  let changed = false
  try {
    before = await refreshCart()
    return await fillCart(restaurantId, items, () => { changed = true })
  } catch (error) {
    error.cartKept = !changed || await restoreCart(before)
    throw error
  }
}

export async function changeQuantity(dishId, quantity) {
  try {
    return setCart(quantity < 1 ? await backend.removeItem(dishId) : await backend.setQuantity(dishId, quantity))
  } catch (error) {
    toast(error.message, 'error')
    return null
  }
}

/** The quantity each dish is on its way to. A press meanwhile counts from here, not from the number still shown. */
const heading = new Map()
/**
 * A press on − or + for a dish that is in the cart. The buttons rest until the server has answered; the caller redraws.
 * A live update can wake them earlier, so a press that comes then is sent after the one before it and never lost.
 */
export async function stepQuantity(button, change) {
  const { id } = button.dataset
  const item = store.cart?.items.find((i) => i.dishId === id)
  const wanted = (heading.get(id) ?? item?.quantity) + change
  if (!item || wanted < 0 || wanted > 50) return
  button.closest('.stepper').querySelectorAll('button').forEach((b) => { b.disabled = true })
  const sending = heading.has(id)
  heading.set(id, wanted)
  if (sending) return
  try {
    for (let sent = null; sent !== heading.get(id);) {
      sent = heading.get(id)
      if (!(await changeQuantity(id, sent)) || sent === 0) break
    }
  } finally { heading.delete(id) }
}
