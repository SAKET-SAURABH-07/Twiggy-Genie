// Tools for judges and developers: a fresh evaluation user, a pasted token, and MCP connection details.
import { backend, getToken, setToken } from '../api.js'
import { busy, html, onActions, paint, toast } from '../dom.js'
import { store } from '../store.js'
import { allergenChoices, citySelect, dietChoices, enter } from './welcome.js'

const toolNames = () => { try { return localStorage.getItem('twiggy.toolnames') === 'on' } catch { return false } }

export function developer(root) {
  let status = null
  function draw() {
    const token = getToken()
    paint(root, html`<div class="page narrow">
      <div class="page-head"><h1>Developer access</h1>
      <p class="muted">Creates real users and orders in this server’s database. Nothing here skips a safety rule.</p></div>
      <div class="settings">
      <section class="panel"><h2>Fresh evaluation user</h2>
        <form data-submit="create" class="stack">
          ${dietChoices('veg')}${allergenChoices()}
          <label class="field"><span>City</span>${citySelect('Bengaluru')}</label>
          <label class="field"><span>Budget (optional)</span><input name="budget" type="number" min="1" max="100000"></label>
          <p class="form-error" role="alert"></p><button class="btn">Create user and enter</button>
        </form></section>
      <section class="panel"><h2>Use an existing token</h2>
        <form data-submit="connect" class="stack">
          <label class="field"><span>Bearer token</span><input name="token" type="password" autocomplete="off" required></label>
          <p class="form-error" role="alert"></p><button class="btn secondary">Connect</button>
        </form></section>
      <section class="panel"><h2>MCP server</h2>
        <p>Streamable HTTP endpoint: <code>${location.origin}/mcp</code></p>
        <p>Send the header <code>Authorization: Bearer &lt;token&gt;</code>.</p>
        ${token && store.user && html`<button class="btn secondary" data-action="copy">Copy my token</button>`}
        <p class="muted" data-genie>${status === null ? 'Checking Genie…' : status.configured ? `Genie is running on ${status.model} (${status.provider}).` : 'Genie has no API key on this server. Everything else works.'}</p>
      </section>
      <section class="panel"><h2>Genie’s steps</h2><label class="switch"><span>Show exact tool names and arguments in chat</span><input type="checkbox" role="switch" data-toolnames ${toolNames() && html`checked`}></label>
        <p class="small">Customers see the same steps in plain words. This setting stays in this browser.</p></section></div>
      <p><a href="#/${store.user ? 'explore' : 'welcome'}">Back to the app</a></p>
    </div>`)
  }
  draw()
  backend.genieStatus().then((result) => {
    status = result
    const note = root.querySelector('[data-genie]')
    if (note) note.textContent = result.configured ? `Genie is running on ${result.model} (${result.provider}).` : 'Genie has no API key on this server. Everything else works.'
  }).catch(() => {})
  const attempt = (form, label, task) => busy(form.querySelector('.btn'), label, async () => {
    const before = getToken()
    try { await task(new FormData(form)) } catch (error) {
      setToken(before)
      form.querySelector('.form-error').textContent = error.status === 401 ? 'That token isn’t valid or has expired.' : error.message
    }
  })
  root.addEventListener('change', (event) => {
    if (!event.target.matches('[data-toolnames]')) return
    try { localStorage.setItem('twiggy.toolnames', event.target.checked ? 'on' : 'off') } catch { toast('This browser won’t remember that.', 'error') }
  })
  return onActions(root, {
    create: (form) => attempt(form, 'Creating…', async (data) => {
      const { token } = await backend.evalToken({
        diet: data.get('dietaryPreference'), allergens: data.getAll('allergens'), city: data.get('city'),
        ...(data.get('budget') ? { budget: Number(data.get('budget')) } : {}),
      })
      await enter(token)
    }),
    connect: (form) => attempt(form, 'Connecting…', (data) => enter(data.get('token').trim())),
    copy: () => navigator.clipboard.writeText(getToken()).then(() => toast('Token copied. Treat it like a password.', 'success'), () => toast('Copying was blocked by the browser.', 'error')),
  })
}
