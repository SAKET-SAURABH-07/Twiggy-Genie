// Who took the pictures. Some of the licences ask for this.
import { CREDITS } from '../photo-credits.js'
import { html, paint } from '../dom.js'
import { photo } from '../photos.js'

export function credits(root) {
  paint(root, html`<div class="page narrow"><div class="page-head"><h1>Photo credits</h1>
    <p class="muted">Photos show the kind of dish, not the restaurant’s own plate. They were cropped and made smaller. The ones not listed here are from <a href="https://unsplash.com/license" rel="noreferrer">Unsplash</a>.</p></div>
    <ul class="credit-list">${CREDITS.map((c) => html`<li>${photo(c.photo, 'ph', { small: true })}<div class="grow"><b>${c.title}</b><p class="muted small">${c.artist} · <a href="${c.licenceUrl}" rel="noreferrer">${c.licence}</a> · <a href="${c.page}" rel="noreferrer">Wikimedia Commons</a></p></div></li>`)}</ul></div>`)
}
