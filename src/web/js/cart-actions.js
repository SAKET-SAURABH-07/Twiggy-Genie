// Adding to the cart happens from several screens, so the "different restaurant" question lives here.
import { backend } from './api.js'
import { html, openDialog, toast } from './dom.js'
import { dishParts } from './format.js'
import { setCart, store } from './store.js'

/** Returns the new cart, or null when nothing was added. */
export async function addDish({ restaurantId, restaurantName, dishId, name, quantity = 1 }) {
  try {
    const cart = setCart(await backend.addToCart(restaurantId, dishId, quantity))
    toast(`${dishParts(name).dish} added to your cart`)
    return cart
  } catch (error) {
    if (error.code !== 'CART_RESTAURANT_MISMATCH') {
      toast(error.message)
      return null
    }
    const choice = await openDialog(html`
      <h2>Start a new cart?</h2>
      <p>Your cart has dishes from ${store.cart?.restaurant?.name ?? 'another restaurant'}. An order can only come from one restaurant.</p>
      <div class="dialog-actions">
        <button class="btn" data-action="close" data-value="switch">Clear cart and add from ${restaurantName}</button>
        <button class="btn secondary" data-action="close">Keep this cart</button>
      </div>`)
    if (choice !== 'switch') return null
    try {
      setCart(await backend.clearCart())
      const cart = setCart(await backend.addToCart(restaurantId, dishId, quantity))
      toast(`New cart started at ${restaurantName}`)
      return cart
    } catch (failure) {
      toast(failure.message)
      return null
    }
  }
}

export async function changeQuantity(dishId, quantity) {
  try {
    return setCart(quantity < 1 ? await backend.removeItem(dishId) : await backend.setQuantity(dishId, quantity))
  } catch (error) {
    toast(error.message)
    return null
  }
}
