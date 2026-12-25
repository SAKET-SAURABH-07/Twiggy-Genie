import { EventEmitter } from 'node:events'

/**
 * "Something about this customer changed", inside this process. Services call `notifyUser` after a
 * commit; open browser streams then read the new state from PostgreSQL. The message carries no data, so
 * a missed or doubled one can never show anything wrong, only later. With several server processes a
 * change made on another one arrives on the stream's slow fallback check instead (see api/events.ts).
 */
const bus = new EventEmitter()
bus.setMaxListeners(0)

export const notifyUser = (userId: string): void => {
  bus.emit(`user:${userId}`)
}

export function onUserChange(userId: string, listener: () => void): () => void {
  bus.on(`user:${userId}`, listener)
  return () => bus.off(`user:${userId}`, listener)
}

/** Wakes the demo simulator, which sleeps while no order is open. */
export const notifyOrderPlaced = (): void => {
  bus.emit('order-placed')
}

export function onOrderPlaced(listener: () => void): () => void {
  bus.on('order-placed', listener)
  return () => bus.off('order-placed', listener)
}
