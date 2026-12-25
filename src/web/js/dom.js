// Tiny HTML templating. Every value is escaped unless it was itself built with html`...`,
// so text from the API (names, chat replies) can never become markup.
import { calm, revealIn } from './motion.js'

class SafeHtml {
  constructor(text) { this.text = text }
}

const ESCAPES = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }
const escape = (value) => String(value).replace(/[&<>"']/g, (c) => ESCAPES[c])

function render(value) {
  if (value === null || value === undefined || value === false || value === true) return ''
  if (value instanceof SafeHtml) return value.text
  if (Array.isArray(value)) return value.map(render).join('')
  return escape(value)
}

export function html(strings, ...values) {
  return new SafeHtml(strings.reduce((out, part, i) => out + render(values[i - 1]) + part))
}

/** Draws from scratch. Right for a new screen; for one that is already showing, use patch(). */
export function paint(element, content) {
  element.innerHTML = render(content)
  revealIn(element)
}

/** Kept as they are when a screen is updated: these belong to the page, not to the template. */
const OWN = new Set(['data-seen', 'data-way', 'style'])
const keyOf = (node) => (node.nodeType === 1 ? node.getAttribute('data-key') : null)
const FIELD = /^(INPUT|SELECT|TEXTAREA)$/
/** Whether an element on the page may become the wanted one. A field keeps what was typed, so it must be the same field; a busy button never is. */
function matches(have, want) {
  if (have.nodeName !== want.nodeName || keyOf(have) !== keyOf(want)) return false
  if (have.nodeType !== 1) return true
  if (have.hasAttribute('aria-busy')) return false
  return !FIELD.test(have.nodeName) || (have.name === want.name && have.type === want.type)
}
const firstClass = (node) => (node.getAttribute?.('class') ?? '').trim().split(/\s+/)[0]

function patchNode(have, want) {
  if (have.isEqualNode(want)) return
  if (have.nodeType !== 1) { have.data = want.data; return }
  for (const { name } of [...have.attributes]) if (!OWN.has(name) && !want.hasAttribute(name)) have.removeAttribute(name)
  for (const { name, value } of want.attributes) if (have.getAttribute(name) !== value) have.setAttribute(name, value)
  patchChildren(have, want)
}
function patchChildren(parent, next) {
  const keyed = new Map([...parent.childNodes].filter((n) => keyOf(n) !== null).map((n) => [keyOf(n), n]))
  let at = parent.firstChild
  for (const want of [...next.childNodes]) {
    const key = keyOf(want)
    let have = null
    if (key !== null) have = keyed.get(key) ?? null
    else if (at && matches(at, want) && (at.nodeType !== 1 || firstClass(at) === firstClass(want))) have = at
    else if (want.nodeType === 1) {
      // Something before it has gone: look a little further for the same kind of element.
      for (let n = at; n && !have; n = n.nextSibling) if (n.nodeType === 1 && matches(n, want) && firstClass(n) === firstClass(want)) have = n
      if (have) while (at !== have) { const gone = at; at = at.nextSibling; gone.remove() }
    }
    if (!have || !matches(have, want)) { parent.insertBefore(want, at); continue }
    if (have === at) at = at.nextSibling
    else parent.insertBefore(have, at)
    patchNode(have, want)
  }
  while (at) { const gone = at; at = at.nextSibling; gone.remove() }
}
/**
 * Updates what is already on the page to match, touching only what differs. Photos do not reload, focus and scrolling
 * stay put, and a changed state can move from the old look to the new. Items of a list carry `data-key`.
 */
export function patch(element, content) {
  const template = document.createElement('template')
  template.innerHTML = render(content)
  patchChildren(element, template.content)
  revealIn(element)
}

/** One listener per screen: elements declare data-action="name" and the matching handler runs. */
export function onActions(root, handlers) {
  const click = (event) => {
    const target = event.target.closest('[data-action]')
    if (!target || !root.contains(target) || target.disabled) return
    const handler = handlers[target.dataset.action]
    if (!handler) return
    if (target.tagName !== 'A' || !target.getAttribute('href')) event.preventDefault()
    handler(target, event)
  }
  const submit = (event) => {
    const handler = handlers[event.target.dataset.submit]
    if (!handler) return
    event.preventDefault()
    handler(event.target, event)
  }
  root.addEventListener('click', click)
  root.addEventListener('submit', submit)
  return () => {
    root.removeEventListener('click', click)
    root.removeEventListener('submit', submit)
  }
}

let toastTimer
export function toast(message) {
  const element = document.getElementById('toast')
  element.textContent = message
  element.classList.add('show')
  clearTimeout(toastTimer)
  toastTimer = setTimeout(() => element.classList.remove('show'), 4000)
}

/** Opens a modal and resolves with the data-close value of the button pressed, or null when dismissed. */
export function openDialog(content, { actions = {}, className = '' } = {}) {
  return new Promise((resolve) => {
    const dialog = document.createElement('dialog')
    dialog.className = `dialog ${className}`
    paint(dialog, content)
    document.body.append(dialog)
    const off = onActions(dialog, { close: (el) => dialog.close(el.dataset.value ?? ''), ...actions })
    dialog.addEventListener('click', (event) => { if (event.target === dialog) dialog.close('') })
    dialog.addEventListener('close', () => {
      off()
      // The answer counts at once; the element stays only for its exit.
      setTimeout(() => dialog.remove(), calm() ? 0 : 220)
      resolve(dialog.returnValue || null)
    })
    dialog.showModal()
  })
}

/** Runs an async task while a button shows it is busy, so a slow request cannot be sent twice. */
export async function busy(button, label, task) {
  const original = button.innerHTML
  button.disabled = true
  button.setAttribute('aria-busy', 'true')
  button.textContent = label
  try {
    return await task()
  } finally {
    if (button.isConnected) {
      button.disabled = false
      button.removeAttribute('aria-busy')
      button.innerHTML = original
    }
  }
}
