// What scrolling does: parts of a page arrive once as you reach them, the plate turns, photos drift, and vines grow.
// Everything is on the page and readable from the start. Nothing here hides anything, waits for anything or runs by itself.
import { calm } from './motion.js'

const OUT = 'cubic-bezier(.23, 1, .32, 1)'
const rise = (node, wait, by = 36) => node.animate([{ translate: `0 ${by}px` }, {}], { duration: 520, delay: wait, easing: OUT, fill: 'backwards' })
const zoom = (img, wait) => img?.animate([{ scale: 1.16 }, {}], { duration: 800, delay: wait, easing: OUT, fill: 'backwards' })
const grow = (node) => {
  node.querySelector('.vine-line')?.animate([{ strokeDashoffset: 1 }, { strokeDashoffset: 0 }], { duration: 900, easing: 'cubic-bezier(.77, 0, .175, 1)' })
  node.querySelectorAll('.aura').forEach((light, i) => light.animate([{ opacity: 0.85, scale: '.35' }, { opacity: 0, scale: '1.5' }], { duration: 900, delay: i * 130, easing: OUT }))
  node.querySelectorAll('.sprout').forEach((leaf, i) => leaf.animate([{ transform: 'rotate(-40deg) scale(.3)', opacity: 0 }, {}], { duration: 420, delay: 180 + i * 80, easing: OUT, fill: 'backwards' }))
}
/** What arrives, and how. The first match wins. */
const ARRIVALS = [
  ['.vine, .scene', grow],
  ['.craving', (node, wait) => node.querySelector('.ph')?.animate([{ rotate: '-70deg', translate: '46px 0' }, {}], { duration: 700, delay: wait, easing: OUT, fill: 'backwards' })],
  // Restaurants and dishes come together, never one after another: those further down travel a little further.
  ['.page .cards > li', (node, wait) => { rise(node, 0, 26 + wait / 5); zoom(node.querySelector('img.ph'), 0) }],
  ['.page .now-list > li, .page .rows > li, .page .lines > li, .credit-list > li, .settings .panel, .group-panel, .promise > li', rise],
  ['.quote, .foot-side, .wish-text', (node, wait) => rise(node, wait, 48)],
  ['.foot-mark', (node, wait) => rise(node, wait, 80)],
]
const ANY = ARRIVALS.map(([selector]) => selector).join(', ')

/** When the customer last scrolled, and when a list last gained or lost something. */
let scrolled = -1e9, changed = -1e9
const met = new WeakSet()
const watcher = new IntersectionObserver((entries) => {
  let together = 0
  for (const { target, isIntersecting } of entries) {
    const first = !met.has(target)
    met.add(target)
    if (!isIntersecting) continue
    watcher.unobserve(target)
    // Already in view when it appeared, or brought into view by a filter or an answer, not by the customer's own scrolling.
    const now = performance.now()
    if (first || calm() || now - scrolled > 500 || now - changed < 700) continue
    ARRIVALS.find(([selector]) => target.matches(selector))?.[1](target, Math.min(together++, 5) * 55)
  }
})
const meet = (node) => {
  if (node.nodeType !== 1 || node.closest('.chat')) return
  if (node.matches(ANY)) watcher.observe(node)
  node.querySelectorAll(ANY).forEach((part) => watcher.observe(part))
}

export function followScroll() {
  let asked = false
  const draw = () => {
    asked = false
    const y = scrollY
    const plate = document.querySelector('.hero .thali'), photo = document.querySelector('.place-photo')
    if (calm()) return
    if (plate && y < innerHeight * 1.2) plate.style.rotate = `${(y * 0.06).toFixed(2)}deg`
    if (photo && y < innerHeight && innerWidth > 760) photo.style.translate = `0 ${(y * 0.22).toFixed(1)}px`
  }
  const ask = () => { if (!asked) { asked = true; requestAnimationFrame(draw) } }
  addEventListener('scroll', () => { scrolled = performance.now(); ask() }, { passive: true })
  meet(document.body)
  const part = (node) => node.nodeType === 1 && node.matches(ANY)
  new MutationObserver((changes) => changes.forEach(({ addedNodes, removedNodes }) => {
    if ([...addedNodes, ...removedNodes].some(part)) changed = performance.now()
    addedNodes.forEach(meet)
  })).observe(document.body, { childList: true, subtree: true })
}
