// The brand in pictures and words: the lamp with its twig, the vine between sections, the quotes and the foot of every page.
import { html } from './dom.js'

export const TAGLINE = 'Make a wish. Make it dinner.'

/** Checked against the books themselves. Never add a line without its source, and never one from a "customer". */
const QUOTES = [
  ['There is no love sincerer than the love of food.', 'George Bernard Shaw', 'Man and Superman'],
  ['One cannot think well, love well, sleep well, if one has not dined well.', 'Virginia Woolf', 'A Room of One’s Own'],
  ['The discovery of a new dish confers more happiness on humanity, than the discovery of a new star.', 'Jean Anthelme Brillat-Savarin', 'The Physiology of Taste'],
]
/** One quote a day for each place that shows one, so neighbouring pages differ and nothing changes while you read. */
export function quote(place = 0) {
  const [words, who, where] = QUOTES[(Math.floor(Date.now() / 86_400_000) + place) % QUOTES.length]
  return html`<figure class="quote"><blockquote>${words}</blockquote><figcaption>${who}, <cite>${where}</cite></figcaption></figure>`
}

const sprout = (x, y, turn, size, n) => html`<g transform="translate(${x} ${y}) rotate(${turn}) scale(${size})"><use class="sprout s${n}" href="#tg-sprout"/></g>`
/** The lamp, large, with the twig curling out of it like smoke. Decoration: whatever it means is written beside it. */
export const lampScene = (className = '') => html`<svg class="scene ${className}" viewBox="0 0 270 250" aria-hidden="true"><path class="vine-line" pathLength="1" d="M149 160C150 122 192 122 214 97C238 69 224 36 194 40C171 44 175 73 197 70"/>
  ${sprout(156, 133, -62, 1.5, 1)}${sprout(178, 119, 38, 1.7, 2)}${sprout(206, 105, 118, 1.5, 3)}${sprout(224, 78, 66, 1.8, 4)}${sprout(214, 46, 12, 1.6, 5)}${sprout(178, 50, -48, 1.4, 6)}
  <circle class="aura" cx="149" cy="142" r="52"/><circle class="aura late" cx="149" cy="142" r="78"/><g transform="translate(20 106) scale(3)"><use href="#tg-lamp"/><use class="leaf" href="#tg-leaf"/></g></svg>`

/** A twig between two parts of a page. It grows when you scroll to it. */
export const vine = () => html`<svg class="vine" viewBox="0 0 640 56" aria-hidden="true"><path class="vine-line" pathLength="1" d="M4 34C60 6 120 6 180 28S300 50 360 28S480 6 540 26S612 42 634 20"/>
  ${[[64, 14, -20], [124, 12, 30], [196, 34, 150], [268, 41, 200], [344, 34, 24], [420, 16, -16], [492, 14, 34], [562, 34, 160]].map(([x, y, turn], i) => sprout(x, y, turn, 1, i + 1))}</svg>`

/** The foot of every page but the chat, which fills the screen. `said`: the page has just used the line itself. */
export const foot = (place, signedIn, logo, said) => html`<div class="foot-in">${quote(place)}
  <div class="foot-side">${!said && html`<p class="foot-line">${TAGLINE}</p>`}<nav aria-label="More">${signedIn && html`<a href="#/explore">Explore</a><a href="#/genie">Ask Genie</a><a href="#/account">Your preferences</a>`}<a href="#/credits">Photo credits</a></nav>
    <p class="small">Dish photos are illustrative. Each restaurant’s own dish may look different.</p></div></div>
  <div class="foot-mark" aria-hidden="true">${logo}</div>`
