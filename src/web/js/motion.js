// Movement that needs a little JavaScript. The rest is CSS, and all of it stops for people who ask for less motion.
const reduced = matchMedia('(prefers-reduced-motion: reduce)')
export const calm = () => reduced.matches

/**
 * Items marked `data-reveal` rise when they are first scrolled to. They are visible by default: only one that starts
 * below the screen is held back, so nothing depends on this having run.
 */
const watcher = 'IntersectionObserver' in window ? new IntersectionObserver((entries) => {
  for (const { target, isIntersecting, boundingClientRect } of entries) {
    if (isIntersecting) {
      if (target.dataset.seen === 'no') target.dataset.seen = 'yes'
      watcher.unobserve(target)
    } else if (!target.dataset.seen && boundingClientRect.top > 0 && boundingClientRect.height > 0) target.dataset.seen = 'no'
  }
}, { rootMargin: '0px 0px -5% 0px' }) : null
export function revealIn(element) {
  if (!watcher || calm()) return
  element.querySelectorAll('[data-reveal]:not([data-seen])').forEach((el) => watcher.observe(el))
}

/** Changes the page with a cross-fade where the browser can. The change itself is never held up, and clicks pass through. */
export function transition(change) {
  if (!document.startViewTransition || calm() || document.hidden) return void change()
  const moving = document.startViewTransition(change)
  // A quicker second change cancels the first animation; that is not an error.
  for (const step of [moving.ready, moving.finished, moving.updateCallbackDone]) step.catch(() => {})
}

/** Tells the quantity controls which way the number is going. */
document.addEventListener('click', (event) => {
  const button = event.target.closest?.('.stepper [data-action]')
  if (button) button.closest('.stepper').dataset.way = button.dataset.action
}, true)

/** A photo that cannot load becomes the plain tile, never a broken picture. */
document.addEventListener('error', (event) => {
  const img = event.target
  if (img.tagName !== 'IMG' || !img.dataset.letter) return
  const tile = document.createElement('span')
  tile.className = `${img.className} tile`
  tile.setAttribute('aria-hidden', 'true')
  tile.textContent = img.dataset.letter
  img.replaceWith(tile)
}, true)
