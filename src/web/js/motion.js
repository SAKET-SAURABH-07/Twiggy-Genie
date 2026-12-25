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
  if (price && !node.closest('.btn, .cart-bar, .cart-strip')) node.animate([{ color: 'var(--color-ink)' }, {}], { duration: 240, easing: 'ease-out' })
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

const SOFT = 'cubic-bezier(.32, .72, 0, 1)'
/** A ring that leaves the edge of a control and is gone. It grows by the same few pixels whatever the size. */
export function ring(node, { by = 7, time = 420 } = {}) {
  if (calm() || !node?.isConnected) return
  const { width, height } = node.getBoundingClientRect()
  if (width === 0) return
  node.animate([{ opacity: 0.95, scale: '1' }, { opacity: 0, scale: `${1 + (2 * by) / width} ${1 + (2 * by) / height}` }], { pseudoElement: '::after', duration: time, easing: OUT })
}
/** Add has just become − 1 +: the same pill opens. Its pink drains away while the two buttons travel out from the middle. */
export function openOut(stepper) {
  if (calm() || !stepper.isConnected) return
  const [less, count, more] = stepper.children
  const reach = stepper.getBoundingClientRect().width / 2 - 22
  stepper.animate([{ opacity: 1 }, { opacity: 0 }], { pseudoElement: '::before', duration: 260, easing: 'ease-out' })
  for (const [button, way] of [[less, 1], [more, -1]]) button.animate([{ opacity: 0, translate: `${way * reach}px 0`, backgroundColor: 'transparent' }, { opacity: 1, backgroundColor: 'transparent', offset: 0.6 }, { opacity: 1, translate: '0 0' }], { duration: 340, easing: SOFT })
  count.animate([{ scale: '.5' }, { scale: '1' }], { duration: 300, easing: OUT })
  ring(stepper, { by: 9, time: 520 })
}
/** − 1 + has just become Add again: the pill closes and fills. */
export function closeUp(button) {
  if (calm() || !button.isConnected) return
  if (!button.matches('.secondary')) button.animate([{ backgroundColor: 'var(--color-paper-3)' }, {}], { duration: 240, easing: 'ease-out' })
  button.querySelector('.word')?.animate([{ opacity: 0, scale: '.7' }, {}], { duration: 220, easing: OUT })
  ring(button)
}
/** Something landed in the cart: a ring leaves the number, and the flame of the lamp in the header leans and settles. */
export function received(count) {
  if (calm()) return
  ring(count, { by: 13, time: 620 })
  document.querySelector('#header .wordmark .leaf')?.animate([{ rotate: '0deg', scale: '1' }, { rotate: '16deg', scale: '1.28', offset: 0.35 }, { rotate: '-7deg', scale: '1.06', offset: 0.7 }, { rotate: '0deg', scale: '1' }], { duration: 640, easing: 'ease-in-out' })
}
const PRESSABLE = '.btn, .chip, .icon-btn, .flip, .stepper button'
document.addEventListener('click', (event) => { const pressed = event.target.closest?.(PRESSABLE); if (pressed && !pressed.disabled) ring(pressed) }, true)

const TONES = ['leafy', 'rosy', 'leafy', 'creamy']
/** Leaves thrown up when an order has been placed, and at no other time. Drawn over the page, takes no presses, clears itself away. */
export function splash(from) {
  if (calm() || document.hidden || !from) return
  const box = from.getBoundingClientRect()
  if (box.width === 0) return
  const layer = document.createElement('div')
  layer.className = 'splash'
  layer.setAttribute('aria-hidden', 'true')
  Object.assign(layer.style, { left: `${box.left + box.width / 2}px`, top: `${box.top + box.height / 2}px` })
  const runs = []
  const add = (className, frames, options) => {
    const bit = document.createElement('i')
    bit.className = className
    if (className.startsWith('bit')) {
      const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg'), use = document.createElementNS('http://www.w3.org/2000/svg', 'use')
      svg.setAttribute('viewBox', '-8 -15 16 16')
      use.setAttribute('href', '#tg-sprout')
      svg.append(use)
      bit.append(svg)
    }
    layer.append(bit)
    runs.push(() => bit.animate(frames, { fill: 'both', ...options }).finished)
  }
  for (const wait of [0, 130]) add('ring', [{ transform: 'scale(.2)', opacity: 0.9 }, { transform: 'scale(1)', opacity: 0 }], { duration: 760, delay: wait, easing: OUT })
  const count = 34
  for (let i = 0; i < count; i++) {
    const turn = ((i + Math.random() * 0.8) / count - 0.5) * 5.4 - Math.PI / 2
    const reach = 110 + Math.random() * 190
    const x = Math.cos(turn) * reach * 1.25, y = Math.sin(turn) * reach, spin = (Math.random() - 0.5) * 520, size = 0.8 + Math.random() * 0.9
    add(`bit ${TONES[i % 4]}`, [
      { transform: 'translate(0, 0) rotate(0deg) scale(.3)', opacity: 1, easing: OUT },
      { transform: `translate(${x}px, ${y}px) rotate(${spin}deg) scale(${size})`, opacity: 1, offset: 0.45, easing: 'cubic-bezier(.4, 0, 1, 1)' },
      { transform: `translate(${x * 1.2}px, ${y + 210}px) rotate(${spin * 1.7}deg) scale(${size * 0.8})`, opacity: 0 },
    ], { duration: 1250 + Math.random() * 450 })
  }
  document.body.append(layer)
  Promise.all(runs.map((run) => run())).catch(() => {}).then(() => layer.remove())
}
