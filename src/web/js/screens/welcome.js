import { backend, setToken } from '../api.js'
import { busy, focusHeading, html, onActions, paint, patch } from '../dom.js'
import { mark, thali } from '../components.js'
import { ALLERGENS, CITIES, DIETS } from '../format.js'
import { refreshCart, setUser } from '../store.js'

export async function enter(token) {
  setToken(token)
  setUser(await backend.me())
  await refreshCart()
  location.hash = '#/explore'
}

/** The word on the button is its name; it is outside the label so the field keeps its own. */
const password = (input) => html`<div class="secret">${field('Password', input.box, input.hint)}<button type="button" data-action="reveal" aria-pressed="false">Show</button></div>`
const field = (label, input, hint) => html`<label class="field"><span>${label}</span>${input}${hint && html`<small>${hint}</small>`}</label>`

export const dietChoices = (selected) => html`<fieldset class="choices"><legend>What do you eat?</legend>${Object.entries(DIETS).map(
  ([value, label]) => html`<label class="choice"><input type="radio" name="dietaryPreference" value="${value}" ${value === selected && html`checked`} required><span>${label}</span></label>`)}</fieldset>`
export const allergenChoices = (selected = []) => html`<fieldset class="choices"><legend>Anything you’re allergic to?</legend>${Object.entries(ALLERGENS).map(
  ([value, label]) => html`<label class="choice"><input type="checkbox" name="allergens" value="${value}" ${selected.includes(value) && html`checked`}><span>${label}</span></label>`)}</fieldset>`
export const citySelect = (selected) => html`<select name="city" required>${!selected && html`<option value="">Choose a city</option>`}${CITIES.map(
  (city) => html`<option ${city === selected && html`selected`}>${city}</option>`)}</select>`

export function welcome(root) {
  let mode = 'signin'
  let step = 0
  let draft = { allergens: [] }

  const signIn = (enters) => html`<form data-submit="signin" class="stack ${enters}" data-key="signin" novalidate>
    <h1>Welcome back</h1>
    ${field('Email', html`<input name="email" type="email" autocomplete="email" required>`)}
    ${password({ box: html`<input name="password" type="password" autocomplete="current-password" required>` })}
    <p class="form-error" role="alert"></p>
    <button class="btn wide big">Sign in</button>
    <p>New here? <button type="button" class="link" data-action="mode" data-mode="signup">Create an account</button></p>
  </form>`

  const steps = [
    () => html`<h1>Create your account</h1>
      ${field('Your name', html`<input name="name" autocomplete="name" maxlength="100" value="${draft.name}" required>`)}
      ${field('Email', html`<input name="email" type="email" autocomplete="email" value="${draft.email}" required>`)}
      ${password({ box: html`<input name="password" type="password" autocomplete="new-password" minlength="8" maxlength="128" value="${draft.password}" required>`, hint: 'At least 8 characters' })}`,
    () => html`<h1>What suits you?</h1><p class="muted">We only show food that fits. You can change this any time.</p>
      ${dietChoices(draft.dietaryPreference)}${allergenChoices(draft.allergens)}`,
    () => html`<h1>Where should it go?</h1>
      ${field('City', citySelect(draft.city))}
      ${field('Address', html`<input name="deliveryAddress" autocomplete="street-address" maxlength="500" value="${draft.deliveryAddress}" required>`)}
      ${field('Usual budget per order (optional)', html`<input name="defaultBudget" type="number" inputmode="numeric" min="1" max="100000" value="${draft.defaultBudget}">`, 'In rupees. A guide for Genie, never a block.')}`,
  ]
  /** Stays from step to step, so the bars fill instead of being drawn again. */
  const progress = () => html`<div class="signup-steps"><p class="muted">Step ${step + 1} of 3</p><div class="progress" aria-hidden="true">${[0, 1, 2].map((n) => html`<i class="${n <= step && 'on'}"></i>`)}</div></div>`
  const signUp = (enters) => html`<form data-submit="next" class="stack ${enters}" data-key="step-${step}" novalidate>${steps[step]()}
    <p class="form-error" role="alert"></p>
    <button class="btn wide big">${step === 2 ? 'Create account' : 'Continue'}</button>
    ${step > 0
      ? html`<button type="button" class="link" data-action="back">Back</button>`
      : html`<p>Already have an account? <button type="button" class="link" data-action="mode" data-mode="signin">Sign in</button></p>`}
  </form>`

  paint(root, html`<div class="welcome">
    <div class="welcome-table band">${thali()}<p>Food that suits you, brought to your door.</p></div>
    <div class="welcome-form"></div></div>`)
  /** Only the form changes; the table beside it stays as it is. `enters` says which way the new step comes from. */
  function draw(enters = '') {
    patch(root.querySelector('.welcome-form'), html`${mode === 'signin' && html`<div class="door">${mark('big')}</div>`}${mode === 'signup' && progress()}${mode === 'signin' ? signIn(enters) : signUp(enters)}
      <p class="small"><a href="#/developer">Developer access</a></p>`)
  }
  const fail = (form, message) => { form.querySelector('.form-error').textContent = message }
  const valid = (form) => {
    const bad = [...form.elements].find((el) => !el.checkValidity())
    if (!bad) return true
    const label = bad.closest('.field')?.querySelector('span')?.textContent
    fail(form, bad.type === 'radio' ? 'Please choose what you eat.' : `${label}: ${bad.validationMessage}`)
    bad.focus()
    return false
  }

  draw()
  return onActions(root, {
    mode: (el) => { mode = el.dataset.mode; step = 0; draw(); focusHeading(root.querySelector('h1')) },
    back: () => { step -= 1; draw('back'); focusHeading(root.querySelector('h1')) },
    reveal: (el) => {
      const input = el.closest('.secret').querySelector('input')
      const show = input.type === 'password'
      input.type = show ? 'text' : 'password'
      el.textContent = show ? 'Hide' : 'Show'
      el.setAttribute('aria-pressed', String(show))
    },
    signin: (form) => {
      if (!valid(form)) return
      const data = new FormData(form)
      return busy(form.querySelector('.btn'), 'Signing in…', async () => {
        try {
          await enter((await backend.login(data.get('email'), data.get('password'))).token)
        } catch (error) {
          fail(form, error.message)
        }
      })
    },
    next: (form) => {
      if (!valid(form)) return
      const data = new FormData(form)
      draft = { ...draft, ...Object.fromEntries(data), ...(step === 1 ? { allergens: data.getAll('allergens') } : {}) }
      if (step < 2) {
        step += 1
        draw('forward')
        root.querySelector('input, select')?.focus()
        return
      }
      return busy(form.querySelector('.btn'), 'Creating your account…', async () => {
        try {
          const { token } = await backend.signup({ ...draft, defaultBudget: draft.defaultBudget ? Number(draft.defaultBudget) : null })
          draft = { allergens: [] }
          await enter(token)
        } catch (error) {
          fail(form, error.message)
          if (error.code === 'EMAIL_EXISTS') { step = 0; draw('back'); fail(root.querySelector('form'), error.message) }
        }
      })
    },
  })
}
