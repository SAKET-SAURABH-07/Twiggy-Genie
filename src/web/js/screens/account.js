import { backend, setToken } from '../api.js'
import { icons } from '../components.js'
import { busy, html, onActions, paint, toast } from '../dom.js'
import { refreshCart, setUser, store } from '../store.js'
import { allergenChoices, citySelect, dietChoices } from './welcome.js'

export function account(root) {
  function draw() {
    const { profile, email } = store.user
    paint(root, html`<div class="page narrow">
      <div class="page-head"><h1>Your account</h1>${email && html`<p class="muted">${email}</p>`}</div>
      <form data-submit="save" class="settings">
        <section class="panel"><h2>What you eat</h2>${dietChoices(profile.dietaryPreference)}${allergenChoices(profile.allergens)}
          <p class="muted small">Dishes that don’t fit are left out everywhere, and Genie follows the same rules.</p></section>
        <section class="panel"><h2>Where it goes</h2>
          <label class="field"><span>Name</span><input name="name" maxlength="100" autocomplete="name" value="${profile.name}" required></label>
          <label class="field"><span>City</span>${citySelect(profile.city)}</label>
          <label class="field"><span>Delivery address</span><input name="deliveryAddress" maxlength="500" autocomplete="street-address" value="${profile.deliveryAddress}" required></label>
          <div class="note">
            <p>${profile.deliveryLocation
              ? 'Delivery times are measured to the location you shared.'
              : `Delivery times are measured from the centre of ${profile.city}. Share your location for a closer estimate.`}</p>
            <button type="button" class="btn secondary" data-action="${profile.deliveryLocation ? 'forget' : 'locate'}">${icons.pin}${profile.deliveryLocation ? 'Stop using my location' : 'Use my location'}</button>
          </div></section>
        <section class="panel"><h2>What you spend</h2>
          <label class="field"><span>Usual budget per order (optional)</span><input name="defaultBudget" type="number" inputmode="numeric" min="1" max="100000" value="${profile.defaultBudget ? Number(profile.defaultBudget) : ''}"><small>In rupees. A guide for Genie, never a block.</small></label></section>
        <p class="form-error" role="alert"></p>
        <div class="save-bar"><button class="btn wide big" data-save>Save changes</button></div>
      </form>
      <p class="centre"><button class="link quiet" data-action="signout">Sign out</button></p>
    </div>`)
  }
  async function save(changes, message) {
    setUser(await backend.updateMe(changes).then(() => backend.me()))
    await refreshCart()
    toast(message)
    if (root.isConnected) draw()
  }
  draw()
  return onActions(root, {
    save: (form) => busy(form.querySelector('[data-save]'), 'Saving…', async () => {
      const data = new FormData(form)
      try {
        await save({
          name: data.get('name'), city: data.get('city'), deliveryAddress: data.get('deliveryAddress'),
          dietaryPreference: data.get('dietaryPreference'), allergens: data.getAll('allergens'),
          defaultBudget: data.get('defaultBudget') ? Number(data.get('defaultBudget')) : null,
        }, 'Saved')
      } catch (error) {
        form.querySelector('.form-error').textContent = error.message
      }
    }),
    locate: (button) => {
      if (!navigator.geolocation) return toast('This browser can’t share a location.')
      return busy(button, 'Finding you…', () => new Promise((resolve) => navigator.geolocation.getCurrentPosition(
        ({ coords }) => save({ deliveryLocation: { lat: coords.latitude, lng: coords.longitude } }, 'Location saved')
          .catch((error) => toast(error.message)).finally(resolve),
        () => { toast('Your location wasn’t shared. Times stay measured from the city centre.'); resolve() },
        { timeout: 10_000 },
      )))
    },
    forget: (button) => busy(button, 'Removing…', () => save({ deliveryLocation: null }, 'Location removed').catch((error) => toast(error.message))),
    signout: async () => {
      await backend.logout().catch(() => {})
      setToken(null)
      setUser(null)
      location.hash = '#/welcome'
    },
  })
}
