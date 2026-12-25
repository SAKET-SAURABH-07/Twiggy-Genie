// Movement that needs a little JavaScript. The rest is CSS, and all of it stops for people who ask for less motion.
const reduced = matchMedia('(prefers-reduced-motion: reduce)')
export const calm = () => reduced.matches
/** Copying the whole screen to move one photo costs a slow phone several frames, so only computers do it. */
const roomy = matchMedia('(min-width: 761px) and (hover: hover)')

/** Carries a photo from the old screen to the new one where the browser can. The change itself is never held up, and clicks pass through. */
export function transition(change) {
  if (!document.startViewTransition || calm() || document.hidden || !roomy.matches) return void change()
  const moving = document.startViewTransition(change)
  // A quicker second change cancels the first animation; that is not an error.
  for (const step of [moving.ready, moving.finished, moving.updateCallbackDone]) step.catch(() => {})
}

const OUT = 'cubic-bezier(.23, 1, .32, 1)'
/** New parts of a screen that is already showing settle in; with `step`, the first few one after another. They can be used from the start. */
export function settle(nodes, { rise = 4, time = 180, step = 0 } = {}) {
  if (calm()) return
  nodes.forEach((node, i) => node.animate([{ opacity: 0, translate: `0 ${rise}px` }, {}], { duration: time, delay: Math.min(i, 5) * step, easing: OUT, fill: 'backwards' }))
}
/** A number that really changed moves into place: from below when it grew, from above when it fell. It is never hidden, and a price is tinted briefly. */
export function roll(node, was) {
  if (calm()) return
  const price = node.dataset.number === 'price'
  const way = Number(node.dataset.key) < Number(was) ? '-' : ''
  node.animate([{ translate: `0 ${way}${price ? '3px' : '35%'}` }, {}], { duration: 150, easing: OUT })
  if (price && !node.closest('.btn, .cart-bar')) node.animate([{ color: 'var(--text)' }, {}], { duration: 240, easing: 'ease-out' })
}
/** Runs a change to a list, then lets what stayed glide from its old place to its new one. Pressed again halfway, it goes on from there. */
export function glide(find, change) {
  if (calm()) return void change()
  const from = [...find()].map((node) => [node, node.getBoundingClientRect().top])
  change()
  const left = from.filter(([node]) => node.isConnected)
  for (const [node] of left) for (const running of node.getAnimations()) if (running.id === 'glide') running.cancel()
  const moves = left.map(([node, top]) => [node, top - node.getBoundingClientRect().top])
  for (const [node, by] of moves) if (Math.abs(by) > 1) node.animate([{ translate: `0 ${by}px` }, {}], { id: 'glide', duration: 190, easing: OUT })
}
/** A row that has already gone from the page fades where it was. Nobody can press or read it any more. */
export function fadeAway(node, list, { top, left, width }) {
  if (calm()) return
  node.removeAttribute('data-key')
  node.setAttribute('aria-hidden', 'true')
  node.inert = true
  Object.assign(node.style, { position: 'absolute', top: `${top}px`, left: `${left}px`, width: `${width}px` })
  list.append(node)
  node.animate([{}, { opacity: 0 }], { duration: 130, easing: 'cubic-bezier(.4, 0, 1, 1)', fill: 'forwards' }).onfinish = () => node.remove()
}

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
