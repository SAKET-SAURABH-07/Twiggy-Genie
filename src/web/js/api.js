// All server access goes through here: the session token, JSON handling and error shape.
const TOKEN_KEY = 'twiggy.session'

export class ApiError extends Error {
  constructor(status, code, message, details, retryAfter) {
    super(message)
    this.status = status
    this.code = code
    this.details = details ?? {}
    this.retryAfter = retryAfter
  }
}

// Private browsing can block storage; the session then lasts until the page is closed.
let memoryToken = null
export function getToken() {
  try { return localStorage.getItem(TOKEN_KEY) ?? memoryToken } catch { return memoryToken }
}
export function setToken(token) {
  memoryToken = token
  try {
    if (token) localStorage.setItem(TOKEN_KEY, token)
    else localStorage.removeItem(TOKEN_KEY)
  } catch { /* memoryToken is enough for this visit */ }
}

let onSignedOut = () => {}
export const whenSignedOut = (callback) => { onSignedOut = callback }

export async function request(path, { method = 'GET', body, headers = {}, signal } = {}) {
  const token = getToken()
  let response
  try {
    response = await fetch(path, {
      method,
      signal,
      headers: {
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
        ...(body !== undefined && !(body instanceof Blob) ? { 'Content-Type': 'application/json' } : {}),
        ...headers,
      },
      body: body === undefined || body instanceof Blob ? body : JSON.stringify(body),
    })
  } catch (error) {
    if (error.name === 'AbortError') throw error
    throw new ApiError(0, 'NETWORK', 'We can’t reach Twiggy Genie. Check your connection and try again.')
  }
  if (response.status === 401 && token && !path.endsWith('/login')) {
    setToken(null)
    onSignedOut()
  }
  return response
}

export async function api(path, options) {
  const response = await request(path, options)
  const data = await response.json().catch(() => null)
  if (!response.ok) {
    const error = data?.error ?? {}
    throw new ApiError(
      response.status,
      error.code ?? 'UNKNOWN',
      error.message ?? 'Something went wrong. Please try again.',
      error.details,
      Number(response.headers.get('Retry-After')) || undefined,
    )
  }
  return data
}

const get = (path) => api(path)
const post = (path, body) => api(path, { method: 'POST', body })

const memberHeader = (member) => (member ? { 'X-Group-Member': member } : {})

export const backend = {
  signup: (data) => post('/api/signup', data),
  login: (email, password) => post('/api/login', { email, password }),
  logout: () => api('/api/logout', { method: 'POST' }),
  me: () => get('/api/me'),
  updateMe: (data) => api('/api/me', { method: 'PATCH', body: data }),
  evalToken: (data) => post('/api/eval/token', data),
  restaurants: (params) => get(`/api/restaurants?${new URLSearchParams(params)}`),
  menu: (id) => get(`/api/restaurants/${encodeURIComponent(id)}/menu`),
  cart: () => get('/api/cart'),
  addToCart: (restaurantId, dishId, quantity) => post('/api/cart/items', { restaurantId, dishId, quantity }),
  setQuantity: (dishId, quantity) => api(`/api/cart/items/${encodeURIComponent(dishId)}`, { method: 'PATCH', body: { quantity } }),
  removeItem: (dishId) => api(`/api/cart/items/${encodeURIComponent(dishId)}`, { method: 'DELETE' }),
  clearCart: () => api('/api/cart', { method: 'DELETE' }),
  preview: () => post('/api/orders/preview'),
  confirmation: (id) => get(`/api/orders/confirmations/${encodeURIComponent(id)}`),
  approve: (id, kind, snapshotHash) => post(`/api/orders/confirmations/${encodeURIComponent(id)}/approve`, { kind, snapshotHash }),
  placeOrder: (data) => post('/api/orders', data),
  orders: () => get('/api/orders'),
  track: (id) => get(`/api/orders/${encodeURIComponent(id)}/track`),
  cancelOrder: (id, reason) => post(`/api/orders/${encodeURIComponent(id)}/cancel`, { reason }),
  conversations: () => get('/api/genie/conversations'),
  conversation: (id) => get(`/api/genie/conversations/${encodeURIComponent(id)}`),
  genieStatus: () => get('/api/genie/status'),
  suggestions: () => get('/api/suggestions'),
  group: () => get('/api/group'),
  startGroup: (restaurantId) => post('/api/group', restaurantId ? { restaurantId } : {}),
  closeGroup: () => api('/api/group', { method: 'DELETE' }),
  guestGroup: (code, member) => api(`/api/group/${encodeURIComponent(code)}`, { headers: memberHeader(member) }),
  joinGroup: (code, name) => post(`/api/group/${encodeURIComponent(code)}/join`, { name }),
  setGuestQuantity: (code, member, dishId, quantity) => api(`/api/group/${encodeURIComponent(code)}/items/${encodeURIComponent(dishId)}`,
    { method: 'PUT', body: { quantity }, headers: memberHeader(member) }),
  voiceStatus: () => get('/api/voice/status'),
}
