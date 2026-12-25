// Sends one message to Genie and reads the reply as server-sent events.
import { ApiError, request } from './api.js'
import { readEvents } from './sse.js'

/** Calls onEvent for every event. Resolves true when the server finished the turn, false if the stream was cut. */
export async function streamTurn({ message, conversationId, signal, onEvent }) {
  const response = await request('/api/genie/chat?stream=true', {
    method: 'POST',
    body: { message, ...(conversationId ? { conversationId } : {}) },
    headers: { Accept: 'text/event-stream' },
    signal,
  })
  if (!response.ok) {
    const error = (await response.json().catch(() => null))?.error
    throw new ApiError(response.status, error?.code ?? 'UNKNOWN', error?.message ?? 'Genie couldn’t answer. Please try again.')
  }
  let finished = false
  try {
    await readEvents(response, (event) => {
      if (event.type === 'done' || event.type === 'error') finished = true
      onEvent(event)
    })
  } catch (error) {
    if (error.name === 'AbortError') throw error
  }
  return finished
}
