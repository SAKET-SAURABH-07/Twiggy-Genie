// Tiny HTML templating. Every value is escaped unless it was itself built with html`...`,
// so text from the API (names, chat replies) can never become markup.

import { roll, settle, closeUp, openOut } from './motion.js'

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
}

/** Kept as they are when a screen is updated: these belong to the page, not to the template. */
const OWN = new Set(['style', 'tabindex'])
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
let inserted = []
function patchChildren(parent, next) {
  const keyed = new Map([...parent.childNodes].filter((n) => keyOf(n) !== null).map((n) => [keyOf(n), n]))
  // What has gone goes first, so what stays keeps its place in the page, its focus and its movement.
  const wanted = new Set([...next.childNodes].map(keyOf))
  let was = null
  for (const [key, node] of keyed) if (!wanted.has(key)) { was = key; node.remove(); keyed.delete(key) }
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
    if (!have || !matches(have, want)) {
      parent.insertBefore(want, at)
      if (want.nodeType === 1) inserted.push(want)
      if (was !== null && want.nodeType === 1 && want.dataset.number) roll(want, was)
      continue
    }
    if (have === at) at = at.nextSibling
    else parent.insertBefore(have, at)
    patchNode(have, want)
  }
  // A row that is fading away removes itself.
  while (at) { const gone = at; at = at.nextSibling; if (!gone.inert) gone.remove() }
}
/**
 * Updates what is already on the page to match, touching only what differs. Photos do not reload, focus and scrolling
 * stay put, and a changed state can move from the old look to the new. Items of a list carry `data-key`.
 * Returns the elements that are new. An empty or failed state that replaces something settles in; a first drawing does not.
 */
export function patch(element, content) {
  const showing = element.hasChildNodes()
  const template = document.createElement('template')
  template.innerHTML = render(content)
  inserted = []
  patchChildren(element, template.content)
  const fresh = inserted
  if (showing) settle(within(fresh, '.empty'))
  // An Add button and its quantity control take turns in one place. Inside something that is itself new, neither is a change.
  for (const node of showing ? fresh : []) if (node.matches('.stepper')) openOut(node); else if (node.matches('.adder')) closeUp(node)
  return fresh
}
/** The elements that match, among these and inside them. */
export const within = (nodes, selector) => nodes.flatMap((node) => [...(node.matches(selector) ? [node] : []), ...node.querySelectorAll(selector)])

/** Moves the keyboard to a heading when the control that was used has gone. */
export function focusHeading(heading) {
  if (!heading) return
  heading.tabIndex = -1
  heading.focus({ preventScroll: true })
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
/** One message at a time. `tone` is success, error or info. An error is read out at once and stays longer. */
export function toast(message, tone = 'info') {
  const element = document.getElementById('toast')
  // Before the words change, so that a screen reader treats them the right way.
  element.setAttribute('role', tone === 'error' ? 'alert' : 'status')
  element.setAttribute('aria-live', tone === 'error' ? 'assertive' : 'polite')
  element.dataset.tone = tone
  paint(element, html`<span>${message}</span>`)
  element.classList.add('show')
  clearTimeout(toastTimer)
  toastTimer = setTimeout(hideToast, tone === 'error' ? 8000 : 4000)
}
export function hideToast() {
  clearTimeout(toastTimer)
  document.getElementById('toast').classList.remove('show')
}
/** For a message about leaving this page: opening a page hides what was said on the last one. */
export const toastOnArrival = (message, tone) => addEventListener('hashchange', () => toast(message, tone), { once: true })

/** Opens a modal and resolves with the data-close value of the button pressed, or null when dismissed. */
export function openDialog(content, { actions = {}, className = '' } = {}) {
  return new Promise((resolve) => {
    const dialog = document.createElement('dialog')
    dialog.className = `dialog ${className}`
    paint(dialog, content)
    const title = dialog.querySelector('h2')
    if (title) { title.id = 'dialog-title'; dialog.setAttribute('aria-labelledby', title.id) }
    document.body.append(dialog)
    const off = onActions(dialog, { close: (el) => dialog.close(el.dataset.value ?? ''), ...actions })
    dialog.addEventListener('click', (event) => { if (event.target === dialog) dialog.close('') })
    dialog.addEventListener('close', () => {
      off()
      // The answer counts at once; the element stays only for its exit.
      setTimeout(() => dialog.remove(), 220)
      resolve(dialog.returnValue || null)
    })
    dialog.showModal()
  })
}

/** Runs an async task while a button shows it is busy, so a slow request cannot be sent twice. */
export async function busy(button, label, task) {
  const original = button.innerHTML
  // A button that is switched off loses the keyboard; it gets it back if nothing else has taken it.
  const focused = document.activeElement === button
  // Other words must not make it narrower: what is beside it would jump.
  button.style.minWidth = `${button.offsetWidth}px`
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
      button.style.minWidth = ''
      if (focused && document.activeElement === document.body) button.focus({ preventScroll: true })
    }
  }
}

/** Like `busy`, for an Add button: it keeps its size and its name, and a tick is drawn in it when `task` gives something back. */
export async function adding(button, task) {
  const focused = document.activeElement === button
  button.disabled = true
  button.dataset.adding = ''
  let done
  try {
    done = await task()
    return done
  } finally {
    delete button.dataset.adding
    if (button.isConnected) {
      button.disabled = false
      if (focused && document.activeElement === document.body) button.focus({ preventScroll: true })
      if (done) {
        button.dataset.added = ''
        setTimeout(() => delete button.dataset.added, 1100)
      }
    }
  }
}
