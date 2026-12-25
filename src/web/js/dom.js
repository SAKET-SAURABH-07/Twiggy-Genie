// Tiny HTML templating. Every value is escaped unless it was itself built with html`...`,
// so text from the API (names, chat replies) can never become markup.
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

export function paint(element, content) {
  element.innerHTML = render(content)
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
      dialog.remove()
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
