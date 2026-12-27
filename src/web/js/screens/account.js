import { backend, setToken } from '../api.js'
import { icons, pageHead } from '../components.js'
import { busy, html, onActions, patch, toast } from '../dom.js'
import { settle } from '../motion.js'
import { refreshCart, setUser, store, subscribe, tabMemory } from '../store.js'
import { allergenChoices, citySelect, dietChoices } from './welcome.js'

const SAVED_MS = 1600
const FRESH_MS = 600

export function account(root) {
  let saved = false
  let timer = null
  let shown = null
  let saving = false
  /** Updated in place: the keyboard stays where it was, and so does anything typed but not saved yet. */
  function draw() {
    shown = store.user
    const { profile, email } = shown
    patch(root, html`<div class="page narrow">
      ${pageHead('Your account', email)}
      <form data-submit="save" class="settings">
        <section class="panel"><h2>What you eat</h2>${dietChoices(profile.dietaryPreference)}${allergenChoices(profile.allergens)}
          <p class="muted small">Dishes that don’t fit are left out everywhere, and Genie follows the same rules.</p></section>
        <section class="panel"><h2>Where it goes</h2>
          <label class="field"><span>Name</span><input name="name" maxlength="100" autocomplete="name" value="${profile.name}" required></label>
          <label class="field"><span>City</span>${citySelect(profile.city)}</label>
          <label class="field"><span>Delivery address</span><input name="deliveryAddress" maxlength="500" autocomplete="street-address" value="${profile.deliveryAddress}" required></label>
          <div class="note" data-place>
            <p>${profile.deliveryLocation
              ? 'Delivery times are measured to the location you shared.'
              : profile.deliveryArea
                ? `Delivery times are measured from ${profile.deliveryArea}, found in your address. Share your location for a closer estimate.`
                : `Delivery times are measured from the centre of ${profile.city}. Name your area in the address, or share your location, for a closer estimate.`}</p>
            <button type="button" class="btn secondary" data-action="${profile.deliveryLocation ? 'forget' : 'locate'}">${icons.pin}${profile.deliveryLocation ? 'Stop using my location' : 'Use my location'}</button>
          </div></section>
        <section class="panel"><h2>What you spend</h2>
          <label class="field"><span>Usual budget per order (optional)</span><input name="defaultBudget" type="number" inputmode="numeric" min="1" max="100000" value="${profile.defaultBudget ? Number(profile.defaultBudget) : ''}"><small>In rupees. A guide for Genie, never a block.</small></label></section>
        <p class="form-error" role="alert"></p>
        <div class="save-bar"><button class="btn wide big" data-save>${saved ? html`<span class="saved">${icons.check}Saved</span>` : 'Save changes'}</button></div>
        <p class="sr" role="status" data-news></p>
      </form>
      <p class="centre"><button class="link quiet" data-action="signout">Sign out</button></p>
    </div>`)
  }
  async function save(changes) {
    saving = true
    try {
      setUser(await backend.updateMe(changes).then(() => backend.me()))
      await refreshCart()
      return true
    } finally { saving = false }
  }
  /** Drawn once the button that was pressed has stopped being busy, so it is still the same button. */
  function show(message) {
    if (!root.isConnected) return
    draw()
    root.querySelector('[data-news]').textContent = message
  }
  async function place(button, label, task, message) {
    if (!(await busy(button, label, task))) return
    show(message)
    settle([...root.querySelectorAll('[data-place] > *')])
  }
  // Genie may have just saved an allergy, and a chat that was left early never says so. An old copy here would show it
  // unticked, so the choices wait a moment for the server's. A slow answer does not hold the form up: it opens and is updated in place.
  patch(root, html`<div class="page narrow">${pageHead('Your account', store.user.email)}<div class="skeleton" aria-hidden="true"></div></div>`)
  Promise.race([backend.me().then(setUser).catch(() => {}), new Promise((resolve) => setTimeout(resolve, FRESH_MS))]).then(() => { if (root.isConnected && !shown && store.user) draw() })
  const stopFollowing = subscribe(() => { if (root.isConnected && store.user && store.user !== shown && !saving) draw() })
  const off = onActions(root, {
    save: async (form) => {
      const data = new FormData(form)
      const problem = form.querySelector('.form-error')
      problem.textContent = ''
      const wanted = {
        name: data.get('name'), city: data.get('city'), deliveryAddress: data.get('deliveryAddress'),
        dietaryPreference: data.get('dietaryPreference'), allergens: data.getAll('allergens').sort(),
        defaultBudget: data.get('defaultBudget') ? Number(data.get('defaultBudget')) : null,
      }
      const before = { ...shown.profile, allergens: [...shown.profile.allergens].sort(), defaultBudget: shown.profile.defaultBudget ? Number(shown.profile.defaultBudget) : null }
      // Only what they changed: an allergy saved from the chat or another tab meanwhile is not theirs to lose here.
      const changes = Object.fromEntries(Object.entries(wanted).filter(([key, value]) => key === 'name' || JSON.stringify(value) !== JSON.stringify(before[key])))
      const done = await busy(form.querySelector('[data-save]'), 'Saving…', () => save(changes).catch((error) => { problem.textContent = error.message }))
      if (!done) return
      saved = true
      show('Your changes are saved')
      clearTimeout(timer)
      timer = setTimeout(() => { saved = false; show('') }, SAVED_MS)
    },
    locate: (button) => {
      if (!navigator.geolocation) return toast('This browser can’t share a location.', 'error')
      return place(button, 'Finding you…', () => new Promise((resolve) => navigator.geolocation.getCurrentPosition(
        ({ coords }) => save({ deliveryLocation: { lat: coords.latitude, lng: coords.longitude } })
          .catch((error) => toast(error.message, 'error')).then(resolve),
        () => { toast('Your location wasn’t shared. Times stay measured from the city centre.'); resolve() },
        { timeout: 10_000 },
      )), 'Location saved')
    },
    forget: (button) => place(button, 'Removing…', () => save({ deliveryLocation: null }).catch((error) => toast(error.message, 'error')), 'Location removed'),
    signout: async () => {
      await backend.logout().catch(() => {})
      // A delivery note belongs to the customer who typed it, not to whoever signs in next in this tab.
      tabMemory.set('note', null)
      setToken(null)
      setUser(null)
      location.hash = '#/welcome'
    },
  })
  return () => { clearTimeout(timer); stopFollowing(); off() }
}
