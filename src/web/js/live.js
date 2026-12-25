// One live stream while signed in. Order progress and cart changes arrive here whoever made them:
// this page, Genie, another tab, an AI assistant over MCP, or a friend in a group order.
import { request } from './api.js'
import { readEvents } from './sse.js'
import { refreshCart, setCart, setGroup, store } from './store.js'

const orderListeners = new Set()
export function onOrderUpdate(listener) {
  orderListeners.add(listener)
  return () => orderListeners.delete(listener)
}
/** Called after a reconnect, when something may have been missed. */
const reconnectListeners = new Set()
export function onReconnect(listener) {
  reconnectListeners.add(listener)
  return () => reconnectListeners.delete(listener)
}

let controller = null

export function startLive() {
  stopLive()
  controller = new AbortController()
  run(controller.signal)
}
export function stopLive() {
  controller?.abort()
  controller = null
}

async function run(signal) {
  let failures = 0
  let connectedBefore = false
  while (!signal.aborted && store.user) {
    try {
      const response = await request('/api/events', { headers: { Accept: 'text/event-stream' }, signal })
      if (response.status === 401) return
      if (response.ok) {
        await readEvents(response, (event) => {
          failures = 0
          if (event.type === 'ready' && connectedBefore) {
            refreshCart().catch(() => {})
            reconnectListeners.forEach((listener) => listener())
          }
          if (event.type === 'ready') connectedBefore = true
          if (event.type === 'cart') { setGroup(event.group); setCart(event.cart) }
          if (event.type === 'order') orderListeners.forEach((listener) => listener(event))
        })
      }
    } catch (error) {
      if (signal.aborted) return
    }
    failures += 1
    await new Promise((resolve) => setTimeout(resolve, Math.min(30_000, 1000 * 2 ** failures)))
  }
}
