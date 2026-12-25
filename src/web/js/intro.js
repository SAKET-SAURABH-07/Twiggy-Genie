// The opening: the lamp lights, a twig grows out along the name and drops its leaves, then the logo moves to its place in the header.
// Loaded before the page is drawn, so the page never flashes first. It plays once per tab, only at the front door:
// a link to an order, a group or a chat goes straight there. Any key or press ends it.
(() => {
  const page = document.documentElement
  if (!/^#?\/?(?:welcome|explore)?$/.test(location.hash)) return
  try {
    if (sessionStorage.getItem('twiggy.opening')) return
    sessionStorage.setItem('twiggy.opening', 'seen')
  } catch { return }
  page.classList.add('opening-on')

  const calm = matchMedia('(prefers-reduced-motion: reduce)').matches
  const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
  const place = () => document.querySelector('#header .wordmark')
  let skip
  const skipped = new Promise((resolve) => { skip = () => resolve(true) })
  addEventListener('keydown', skip, { once: true, capture: true })
  addEventListener('pointerdown', skip, { once: true, capture: true })

  /** The drawing has finished and the app has drawn its header. A slow start is given a few seconds, then shown as it is. */
  async function played(stage) {
    await Promise.all(stage.getAnimations({ subtree: true }).map((one) => one.finished.catch(() => {})))
    await wait(calm ? 700 : 150)
    for (let tries = 0; !place() && tries < 50; tries++) await wait(100)
    return false
  }

  addEventListener('DOMContentLoaded', async () => {
    const stage = document.querySelector('.opening')
    const ground = stage.querySelector('.opening-ground')
    const drawing = stage.querySelector('svg')
    const words = stage.querySelector('.opening-line')
    const quick = await Promise.race([skipped, played(stage)])
    removeEventListener('keydown', skip, { capture: true })
    removeEventListener('pointerdown', skip, { capture: true })
    stage.style.pointerEvents = 'none'
    const to = place()?.getBoundingClientRect()
    const from = drawing.getBoundingClientRect()
    const fade = (node, time) => node.animate([{ opacity: 1 }, { opacity: 0 }], { duration: time, easing: 'cubic-bezier(.23, 1, .32, 1)', fill: 'forwards' }).finished
    if (quick || calm || !to?.width) await fade(stage, calm || quick ? 180 : 300)
    else {
      // The same drawing at two sizes, so one move and one scale land it exactly on the logo in the header.
      // The page appears once the logo is nearly there, so the two are never read on top of each other.
      const move = drawing.animate([{ transform: 'none' }, { transform: `translate(${to.left - from.left}px, ${to.top - from.top}px) scale(${to.width / from.width})` }],
        { duration: 620, easing: 'cubic-bezier(.77, 0, .175, 1)', fill: 'forwards' })
      await Promise.all([move.finished, fade(words, 200), wait(360).then(() => fade(ground, 320))])
    }
    page.classList.remove('opening-on')
    stage.remove()
  }, { once: true })
})()
