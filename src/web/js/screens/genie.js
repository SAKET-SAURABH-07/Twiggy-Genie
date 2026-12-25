import { backend } from '../api.js'
import { lampScene, TAGLINE } from '../brand.js'
import { addDish, stepQuantity } from '../cart-actions.js'
import { addWord, cartBill, facts, foodMark, icons, mark, orderBars, previewBill, price, stepper, thali } from '../components.js'
import { adding, html, onActions, paint, patch, toast, within } from '../dom.js'
import { allergenText, DIET_SHORT, dishParts, orderNumber, plural, rupees, spice, STATUS, time, when } from '../format.js'
import { offeredDishes } from '../genie-options.js'
import { streamTurn } from '../genie-stream.js'
import { starters } from '../ideas.js'
import { calm, settle, splash } from '../motion.js'
import { dishPhoto } from '../photos.js'
import { onOrderUpdate, onReconnect } from '../live.js'
import { listen, speak, stopSpeaking, voiceSupport } from '../voice.js'
import { refreshCart, setCart, setUser, store, subscribe, tabMemory } from '../store.js'

/** What Genie did, in plain words. Tools without a line here stay out of sight. */
const ACTIVITY = {
  search_restaurants: ['Looking through restaurants', 'Looked through restaurants'],
  get_menu: ['Reading the menu', 'Read the menu'],
  add_to_cart: ['Adding to your cart', 'Added to your cart'],
  update_cart_item: ['Updating your cart', 'Updated your cart'],
  clear_cart: ['Clearing your cart', 'Cleared your cart'],
  view_cart: ['Checking your cart', 'Checked your cart'],
  preview_order: ['Preparing your order', 'Prepared your order for review'],
  track_order: ['Checking your order', 'Checked your order'],
  list_orders: ['Checking your orders', 'Checked your orders'],
  cancel_order: ['Cancelling your order', 'Cancelled your order'],
  get_usual_order: ['Looking up your usual', 'Looked up your usual'],
  place_order: ['Placing your order', 'Checked your yes'],
}

/** What Genie is busy with once a step is back and before the next one starts. */
const AFTER = {
  search_restaurants: 'Collecting the dishes that fit you',
  get_menu: 'Choosing from the menu',
  add_to_cart: 'Checking your cart and total',
  update_cart_item: 'Checking your cart and total',
  view_cart: 'Going through your cart',
  preview_order: 'Getting your bill ready',
  track_order: 'Reading the latest status',
  list_orders: 'Going through your orders',
  get_usual_order: 'Looking at what you usually have',
}

/** Saved with a reply by the server itself. They are not tool calls. */
const SERVER_NOTES = new Set(['order_placed', 'profile_question', 'profile_saved', 'restriction_question', 'restriction_dropped', 'budget_check', 'preference_question', 'dish_question', 'order_question'])

/** Provider problems in the customer's words; anything else already reads well from the server. */
const PLAIN_ERRORS = {
  LLM_NOT_CONFIGURED: 'Genie isn’t available right now. You can still browse and order as usual.',
  LLM_RATE_LIMITED: 'Genie is very busy right now. Please try again in a minute.',
  LLM_TIMEOUT: 'Genie took too long to answer. Please try again.',
  // What the provider says about these is written for whoever runs the app.
  LLM_UNAVAILABLE: 'Genie couldn’t answer just now. Please try again, or browse and order as usual.',
  LLM_PROVIDER_ERROR: 'Genie couldn’t answer just now. Please try again, or browse and order as usual.',
  LLM_STREAM_ERROR: 'Genie couldn’t answer just now. Please try again, or browse and order as usual.',
  LLM_REQUEST_FAILED: 'Genie isn’t available right now. You can still browse and order as usual.',
  LLM_PROVIDER_KEY_MISMATCH: 'Genie isn’t available right now. You can still browse and order as usual.',
}
const plainError = (error) => PLAIN_ERRORS[error?.code] ?? error?.message ?? 'Genie couldn’t finish that. Please try again.'

/** The questions Genie asks in fixed words that a plain yes or no answers. The buttons send exactly that word. */
const YES_OR_NO = new Set(['Asked whether to avoid this', 'Asked whether to end a restriction'])

/** Where to keep an allergy the customer named: the server's fixed question, and its two answers. */
const ASKS_WHERE = 'Asked whether to save this to the profile'
const WHERE = ['Save to my account', 'Only this chat']

/** What one step was about, in the customer's words. Built from the request and its result, never from an error code. */
function describe({ name, arguments: args = {}, ok, summary = '' }) {
  if (!ok) return NOT_DONE[/^([A-Z_]+):/.exec(summary)?.[1]] ?? 'That didn’t go through.'
  if (name === 'search_restaurants') {
    const found = /Found (\d+)/.exec(summary)?.[1]
    const wanted = [
      args.dishQuery ?? args.query ?? args.cuisine, args.maxDishPrice && `under ${rupees(args.maxDishPrice * 100)}`, args.maxEtaMinutes && `within ${args.maxEtaMinutes} min`,
      args.minRating && `rated ${args.minRating} or more`, args.openNow && 'open now', args.city && `in ${args.city}`,
    ].filter(Boolean).join(', ')
    return [wanted.replace(/^./, (c) => c.toUpperCase()), found && plural(Number(found), 'place')].filter(Boolean).join(' · ')
  }
  if (name === 'get_menu') {
    const [, count, place] = /Loaded (\d+) .* from (.+)$/.exec(summary) ?? []
    return place ? `${place} · ${plural(Number(count), 'dish', 'dishes')}` : ''
  }
  const items = /^(\d+) item\(s\)(?:, total (₹[\d.,]+))?/.exec(summary)
  if (items) return [plural(Number(items[1]), 'dish', 'dishes'), items[2] && `total ${items[2]}`].filter(Boolean).join(', ')
  return /total (₹[\d.,]+)/.exec(summary)?.[1] ?? ''
}
/** Why a step changed nothing, for the reasons a customer can do something about. The code itself is never shown. */
const NOT_DONE = {
  CUSTOMER_DID_NOT_ASK: 'Nothing changed. Genie checks with you first.',
  CUSTOMER_SAID_NOT_YET: 'Nothing prepared, because you said not to order yet.',
  NO_OTHER_DISH: 'Nothing added, because you asked for no other dish.',
  ALREADY_ADDED: 'Nothing added. It was in your cart already.',
  OVER_CUSTOMER_LIMIT: 'Nothing changed. It would go over your limit.',
  OVER_PRICE_LIMIT: 'Nothing changed. It would go over your limit.',
  DIETARY_VIOLATION: 'Nothing changed. It doesn’t fit your diet.',
  ALLERGEN_VIOLATION: 'Nothing changed. It lists something you avoid.',
  CART_RESTAURANT_MISMATCH: 'Nothing added. Your cart is from another restaurant.',
}
/** Set under Developer access. Customers never see tool names or arguments. */
const showsToolNames = () => { try { return localStorage.getItem('twiggy.toolnames') === 'on' } catch { return false } }

/** Bold, bullets and paragraphs only. Everything goes through html`...`, so it is always escaped. */
function richText(text, writing) {
  const inline = (line) => line.split(/(\*\*[^*]+\*\*)/).map((part) => (part.startsWith('**') && part.endsWith('**') ? html`<b>${part.slice(2, -2)}</b>` : part.replace(/[*`]/g, '')))
  const broken = (lines) => lines.map((l, i) => [i > 0 && html`<br>`, inline(l)])
  const blocks = []
  for (const raw of text.split('\n')) {
    const line = raw.trim()
    if (!line) { blocks.push({ kind: 'gap' }); continue }
    const item = /^(?:[-*•]|\d+[.)])\s+(.*)$/.exec(line)
    const last = blocks.at(-1)
    if (item) {
      if (last?.kind === 'list') last.items.push([item[1]])
      else blocks.push({ kind: 'list', items: [[item[1]]] })
    } else if (last?.kind === 'list' && /^\s/.test(raw)) last.items.at(-1).push(line)
    else if (last?.kind === 'text') last.lines.push(line)
    else blocks.push({ kind: 'text', lines: [line.replace(/^#+\s*/, '')] })
  }
  // While the reply is being written, a mark after its last word says that there is more to come.
  const shown = blocks.filter((b) => b.kind !== 'gap')
  const caret = (last) => writing && last && html`<i class="caret" aria-hidden="true"></i>`
  return shown.map((b, n) => b.kind === 'list' ? html`<ul>${b.items.map((lines, i) => html`<li>${broken(lines)}${caret(n === shown.length - 1 && i === b.items.length - 1)}</li>`)}</ul>`
    : html`<p>${broken(b.lines)}${caret(n === shown.length - 1)}</p>`)
}

/** The dishes this turn's searches returned that can be ordered now and that the reply offers, as one-tap cards. */
function dishesInReply(turn) {
  const returned = turn.calls.flatMap((call) =>
    call.name === 'search_restaurants' ? (call.result?.restaurants ?? []).flatMap((r) => (r.matchingDishes ?? []).map((d) => ({ ...d, restaurantId: r.id, restaurantName: r.name, open: r.isOrderable })))
    : call.name === 'get_menu' ? (call.result?.items ?? []).map((d) => ({ ...d, restaurantName: call.result.restaurant.name, open: call.result.restaurant.isOrderable })) : [])
  return offeredDishes(turn.text, returned).filter((dish) => dish.open)
}

export function genie(root, { id, query }) {
  let conversationId = id
  let conversations = []
  let turns = []
  let sending = false
  let loadError = null
  let loading = Boolean(id)
  let controller = null
  let listening = null
  let ideas = null
  /** Which dish cards are turned over, by turn and dish. */
  const turned = new Set()
  let speakReplies = tabMemory.get('speak') === 'on'

  const REST = 'What do you feel like?'

  paint(root, html`<div class="genie band">
    <aside class="history" aria-label="Conversations"></aside>
    <section class="chat"><h1 class="sr">Genie</h1><div class="log" role="log" aria-live="off" tabindex="0" aria-label="Conversation"></div><p class="sr" role="status" data-announce></p>
      <div class="foot-chat"><div class="chat-dock"><button type="button" class="latest" data-action="latest" hidden>Latest message</button>
      <form class="composer" data-submit="send"><textarea name="message" rows="1" maxlength="2000" enterkeyhint="send" aria-label="Message Genie" placeholder="${REST}"></textarea>
        <button type="button" class="icon-btn" data-action="mic" aria-label="Speak your request" aria-pressed="false" hidden>${icons.mic}</button>
        <button type="button" class="icon-btn" data-action="speaker" aria-label="Read replies aloud" aria-pressed="${speakReplies ? 'true' : 'false'}" hidden>${icons.speaker}</button>
        <button class="icon-btn send" data-send aria-label="Send">${icons.send}</button></form></div></div></section>
    <aside class="live-cart" aria-label="Cart beside the chat"></aside></div>`)
  const log = root.querySelector('.log')
  const box = root.querySelector('textarea')
  const announce = (text) => { root.querySelector('[data-announce]').textContent = text }

  /** Always shows the real cart, whoever changed it: you, Genie, a friend or another app. */
  function drawCart() {
    const cart = store.cart
    const follow = turns.length > 0 && nearEnd()
    patch(root.querySelector('.live-cart'), !cart?.items.length
      ? html`<div class="bill"><h2>Your cart</h2><p class="bill-note">Empty for now. It fills up here as you chat.</p></div>`
      : html`${cartBill(cart, 'Your cart', cart.restaurant?.name, html`<a class="btn wide" href="#/cart">Edit cart</a>`)}
        <a class="cart-strip" href="#/cart"><b class="num">${plural(cart.items.reduce((n, i) => n + i.quantity, 0), 'item')}, ${price(cart.totalPaise)}</b><span>${cart.restaurant?.name}</span></a>`)
    // The strip takes room from the chat on a phone; keep the newest message in view.
    if (follow) toEnd()
  }

  const earlier = () => root.querySelector('.earlier')
  /** On a computer the earlier chats are a column. On a phone they are a list that opens over the chat. */
  const roomForHistory = () => window.innerWidth > 900
  function drawHistory() {
    // A new reply updates the list; it must not close one that someone is reading.
    const open = earlier()?.open ?? roomForHistory()
    patch(root.querySelector('.history'), html`<button class="btn secondary wide" data-action="new">${icons.plus}New chat</button>
      ${conversations.length > 0 && html`<details class="earlier" ${open && html`open`}><summary>Earlier</summary><ul>${conversations.map((c) => html`<li data-key="${c.id}"><a href="#/genie/${c.id}" ${c.id === conversationId && html`aria-current="page"`}><span class="clip">${c.title}</span><small>${when(c.updatedAt)}</small></a></li>`)}</ul></details>`}`)
  }

  function activity(turn) {
    // Three searches in a row read as one step, not three.
    const lines = []
    for (const call of turn.calls) {
      const words = ACTIVITY[call.name]
      if (!words) continue
      const label = call.ok === false ? null : call.ok ? words[1] : `${words[0]}…`
      if (label && lines.at(-1)?.label !== label) lines.push({ label, busy: call.ok === undefined })
    }
    return html`${lines.length > 0 && html`<ul class="activity">${lines.map((l) => html`<li class="${l.busy && 'busy'}">${!l.busy && icons.check}${l.label}</li>`)}</ul>`}${trace(turn)}`
  }
  /** One line for right now. It follows what the server reports, so it never claims work that is not happening. */
  function doing(turn) {
    const last = turn.calls.findLast((c) => ACTIVITY[c.name])
    if (!last) return turn.heard ? 'Thinking' : 'Reading your message'
    if (last.ok === undefined) return ACTIVITY[last.name][0]
    return last.ok ? AFTER[last.name] ?? 'Thinking' : 'Thinking of another way'
  }
  /** While Genie works: the steps it has finished with what each one found, then the one it is on. */
  function working(turn) {
    const steps = turn.calls.filter((c) => ACTIVITY[c.name] && c.ok !== undefined).map((c) => ({ ok: c.ok, label: ACTIVITY[c.name][c.ok ? 1 : 0], detail: describe(c) }))
      .filter((s, i, all) => s.label !== all[i - 1]?.label || s.detail !== all[i - 1]?.detail)
    const now = doing(turn)
    const running = turn.calls.findLast((c) => ACTIVITY[c.name] && c.ok === undefined)
    const about = running && describe({ ...running, ok: true, summary: '' })
    const seconds = Math.floor((Date.now() - turn.began) / 1000)
    return html`<div class="at-work">${steps.length > 0 && html`<ol class="did">${steps.map((s, i) => html`<li data-key="step-${i}" class="${!s.ok && 'failed'}">${s.ok ? icons.check : icons.minus}<span>${s.label}</span>${s.detail && html`<small>${s.detail}</small>`}</li>`)}</ol>`}
      <p class="doing"><b data-key="${now}">${now}…</b>${about && html`<small>${about}</small>`}${seconds >= 3 && html`<small class="num" aria-hidden="true">${seconds}s</small>`}${seconds >= 14 && html`<small class="late">This one is taking a little longer.</small>`}</p></div>`
  }
  /** The steps behind a reply, in plain words. With tool names switched on, the exact calls instead. */
  function trace(turn) {
    const exact = showsToolNames()
    const finished = turn.calls.filter((c) => c?.name && typeof c.ok === 'boolean' && !SERVER_NOTES.has(c.name))
    // Trying the same thing again with the same outcome is one step to a customer, not five.
    const steps = finished.flatMap((c) => (ACTIVITY[c.name] ? [{ ok: c.ok, label: ACTIVITY[c.name][c.ok ? 1 : 0], detail: describe(c) }] : []))
      .filter((s, i, all) => s.label !== all[i - 1]?.label || s.detail !== all[i - 1]?.detail)
    const calls = exact ? finished : steps
    if (calls.length === 0) return ''
    const step = (c) => {
      if (!exact) return html`<li class="${!c.ok && 'failed'}"><b>${c.label}</b>${c.detail && html`<small>${c.detail}</small>`}</li>`
      const args = Object.entries(c.arguments ?? {}).map(([key, value]) => `${key}: ${typeof value === 'string' ? value : JSON.stringify(value)}`).join(', ')
      return html`<li class="${!c.ok && 'failed'}"><code>${c.name}</code>${args && html` <span>${args}</span>`}<small>${c.ok ? '' : 'Refused. '}${c.summary}</small></li>`
    }
    return html`<details class="trace" ${turn.traceOpen && html`open`} data-turn="${turns.indexOf(turn)}"><summary>${exact ? plural(calls.length, 'tool call') : `How Genie got here: ${plural(calls.length, 'step')}`}</summary>${turn.traceOpen && html`<ol>${calls.map(step)}</ol>`}</details>`
  }
  /** A live card in the chat for an order: each step appears as the server pushes it. */
  function orderCard(turn) {
    const { tracking } = turn
    if (!tracking) return html`<p class="order-placed">${icons.check} Order ${orderNumber(turn.orderId)} placed. <a href="#/orders/${turn.orderId}">Follow it</a></p>`
    const { order, history } = tracking
    const active = !['DELIVERED', 'CANCELLED'].includes(order.status)
    return html`<section class="track-card" aria-label="Order from ${order.restaurantName}"><h3>${STATUS[order.status].title}</h3>
      <div class="muted">${facts(order.restaurantName, rupees(order.totalPaise), active && order.estimatedDeliveryAt && `around ${time(order.estimatedDeliveryAt)}`)}</div>
      ${orderBars(order.status)}
      <ul>${history.map((h) => html`<li data-key="${h.toStatus}">${icons.check}<span class="grow">${STATUS[h.toStatus].step}</span><time class="num">${time(h.createdAt)}</time></li>`)}</ul>
      <p><a href="#/orders/${order.id}">Follow it</a>${history.some((h) => h.simulated) && html` <small class="muted">Demo progress, not a real kitchen</small>`}</p></section>`
  }
  /** A dish Genie offered, as a card that turns over: the dish and its price in front, what the menu records behind. */
  function flashcard(d, card, held) {
    const { dish, option } = dishParts(d.name)
    const over = turned.has(card)
    const turn = (label) => html`<button type="button" class="flip" data-action="flip" data-card="${card}" aria-label="${label}">${icons.flip}</button>`
    return html`<li class="suggestion flash ${over && 'over'}" data-key="${d.id}"><div class="flash-in">
      <div class="face front" ${over && html`inert`}><div class="flash-photo">${dishPhoto(d.name, { small: false })}${turn(`About ${d.name}`)}</div>
        <div class="flash-text"><b>${foodMark(d.vegType)}<span>${dish}</span></b><small>${d.restaurantName}</small><small>${facts(option, spice(d.spiceLevel), `about ${d.etaMinutes} min`)}</small></div>
        <div class="flash-foot"><span class="price-text">${rupees(d.pricePaise)}</span>
          ${held > 0 ? stepper(held, d.name, d.id) : html`<button class="btn adder" data-action="add" data-dish="${d.id}" data-restaurant="${d.restaurantId}" data-place="${d.restaurantName}" data-name="${d.name}" aria-label="Add ${d.name} from ${d.restaurantName}">${addWord()}</button>`}</div></div>
      <div class="face behind" ${!over && html`inert`}>${turn(`Back to ${d.name}`)}<b>${dish}</b>
        <dl>${[['From', d.restaurantName], ['Choice', option], ['Spice', spice(d.spiceLevel)], ['Allergens', Array.isArray(d.allergens) && allergenText(d.allergens)]].filter(([, value]) => value).map(([name, value]) => html`<div><dt>${name}</dt><dd>${value}</dd></div>`)}</dl></div></div></li>`
  }
  function outcome(turn) {
    if (turn.preview) {
      const current = turn === turns.at(-1)
      return html`<div class="turn-card">${previewBill(turn.preview, 'Your order', turn.preview.snapshot.restaurant.name, html`
        <p class="bill-note">Not ordered yet. About ${turn.preview.snapshot.restaurant.eta_minutes} min once you confirm.</p>
        ${current && turn.done ? html`<button class="btn wide" data-action="yes">${turn.secondYes ? 'Yes, I’m sure' : 'Yes, place it'}</button>${!turn.preview.restrictionNotice?.uncheckedAllergens.length && html`<a class="btn secondary wide" href="#/review/${turn.preview.confirmationId}">Review first</a>`}` : current ? '' : html`<p class="bill-note">Continue below for the latest version.</p>`}`)}</div>`
    }
    if (turn.cart?.items.length && turn.changedCart) {
      return html`<div class="turn-card">${cartBill(turn.cart, 'Your cart', turn.cart.restaurant?.name, turn === turns.at(-1) && html`<a class="btn wide" href="#/cart">View cart</a>`)}</div>`
    }
    if (turn === turns.at(-1) && turn.done && turn.calls.some((c) => YES_OR_NO.has(c.summary))) {
      return html`<div class="quick"><button class="btn secondary" data-action="answer">Yes</button><button class="btn secondary" data-action="answer">No</button></div>`
    }
    const dishes = turn.done ? dishesInReply(turn) : []
    const held = (d) => store.cart?.items.find((i) => i.dishId === d.id)?.quantity ?? 0
    const at = turns.indexOf(turn)
    return dishes.length > 0 && html`<ul class="suggestions">${dishes.map((d) => flashcard(d, `${at}:${d.id}`, held(d)))}</ul>`
  }
  /** Under the reply and its dishes, because the dishes were asked for first. */
  const whereToKeep = (turn) => turn === turns.at(-1) && turn.done && !turn.preview && turn.calls.some((c) => c.summary === ASKS_WHERE || c.awaitingSave) &&
    html`<div class="quick keep-choice" role="group" aria-label="Remember what you avoid">${turn.calls.some((c) => !SERVER_NOTES.has(c.name)) && html`<p class="muted">Remember what you avoid:</p>`}${WHERE.map((answer) => html`<button class="btn secondary" data-action="answer">${answer}</button>`)}</div>`
  const turnView = (turn) => html`${turn.user && html`<p class="mine">${turn.user}</p>`}
    ${turn.orderId && !turn.text ? orderCard(turn) : html`<div class="reply">${mark(!turn.done && !turn.error ? 'working' : '')}${turn.text || turn.done || turn.error ? activity(turn) : working(turn)}
      ${turn.text && richText(turn.text, !turn.done && !turn.error)}${turn.orderId ? orderCard(turn) : (turn.text || turn.done || turn.error) && outcome(turn)}${whereToKeep(turn)}
      ${turn.error && html`<div class="note warn" role="alert"><p>${turn.error}</p>${turn === turns.at(-1) && html`<button class="btn secondary" data-action="again">Try again</button>`}</div>`}</div>`}`

  let drawn = false
  const nearEnd = () => log.scrollHeight - log.scrollTop - log.clientHeight < 160
  const toEnd = (behavior = 'instant') => log.scrollTo({ top: log.scrollHeight, behavior: calm() ? 'instant' : behavior })
  function drawLog({ stick = true } = {}) {
    if (!store.user) return
    if (loadError) return patch(log, html`<div class="empty" role="alert">${thali(0)}<h2>That conversation didn’t load</h2><p>${loadError.message}</p><button class="btn secondary" data-action="new">Start a new one</button></div>`)
    const { profile } = store.user
    const follow = stick || nearEnd()
    const fresh = patch(log, turns.length === 0 ? (loading ? html`<p class="loading">Opening your chat…</p>` : html`<div class="intro">${lampScene()}<p class="tagline">${TAGLINE}</p><h2>What are you in the mood for?</h2>
      <p class="muted">Genie follows your saved preferences: ${DIET_SHORT[profile.dietaryPreference]}${profile.allergens.length > 0 && ', with your allergens left out'}. You always confirm the order yourself.</p>
      <ul class="starters">${starters(ideas).map((s) => html`<li><button class="chip" data-action="starter"><span>${s}</span>${icons.next}</button></li>`)}</ul></div>`)
      : turns.map((turn, i) => html`<div class="turn" data-key="turn-${i}">${turnView(turn)}</div>`))
    if (drawn) settle(within(fresh, '.intro'), { rise: 0, time: 150 })
    drawn = true
    if (turns.length === 0) log.scrollTop = 0
    else if (follow) toEnd()
    showLatest()
  }
  /** While a reply is written only its own turn is drawn, so the work does not grow with the length of the chat. */
  function drawTurn(turn) {
    const element = log.querySelector(`[data-key="turn-${turns.indexOf(turn)}"]`)
    if (!element) return drawLog({ stick: false })
    const follow = nearEnd()
    patch(element, turnView(turn))
    if (follow) toEnd()
    root.querySelector('.latest').hidden = follow
  }
  const showLatest = () => { root.querySelector('.latest').hidden = turns.length === 0 || nearEnd() }
  function setSending(value) {
    sending = value
    const button = root.querySelector('[data-send]')
    button.setAttribute('aria-label', value ? 'Working…' : 'Send')
    button.toggleAttribute('data-busy', value)
    button.disabled = value
    // A reply that ends in a question is waiting for an answer in the customer's own words.
    if (!value) box.placeholder = turns.at(-1)?.text.trim().endsWith('?') ? 'Reply to Genie' : REST
  }

  function fromSaved(messages) {
    const list = []
    for (const m of messages) {
      const calls = Array.isArray(m.toolCalls) ? m.toolCalls.filter((c) => c?.name) : []
      const placed = calls.find((c) => c.name === 'order_placed')
      if (m.role === 'user') list.push({ user: m.content, calls: [], text: '', done: true })
      else if (placed) {
        // Placed from chat: the reply answers the customer's "yes". Placed elsewhere: a note of its own.
        const answered = list.at(-1)?.user && !list.at(-1).text && !list.at(-1).orderId ? list.at(-1) : null
        if (answered) Object.assign(answered, { text: m.content, orderId: placed.orderId, calls: calls.map((c) => ({ ...c })) })
        else list.push({ orderId: placed.orderId, calls: [], done: true })
      }
      else if (list.at(-1)?.user && !list.at(-1).text && !list.at(-1).orderId) Object.assign(list.at(-1), { text: m.content, calls: calls.map((c) => ({ ...c })) })
      else list.push({ calls: [], text: m.content, done: true })
    }
    return list
  }
  /** Fills in the current status of orders mentioned in a reopened chat. */
  async function loadTracking() {
    await Promise.all(turns.filter((t) => t.orderId).map(async (t) => { t.tracking = await backend.track(t.orderId).catch(() => t.tracking) }))
    if (root.isConnected) drawLog({ stick: false })
  }
  const loadConversations = async () => {
    try { conversations = (await backend.conversations()).conversations } catch { return }
    if (root.isConnected) drawHistory()
  }

  /** The server finishes and saves a reply even if the connection drops, so fetch it instead of asking again. */
  async function recover(turn) {
    for (let attempt = 0; attempt < 12 && root.isConnected; attempt++) {
      await new Promise((resolve) => setTimeout(resolve, 2500))
      if (!conversationId) break
      const saved = await backend.conversation(conversationId).then((c) => fromSaved(c.messages), () => null)
      const last = saved?.at(-1)
      if (last?.user === turn.user && last.text) {
        turns = saved
        await refreshCart().catch(() => {})
        return true
      }
    }
    return false
  }

  async function send(message, { spoken = false } = {}) {
    if (sending || !message.trim()) return
    stopSpeaking()
    loadError = null
    const turn = { user: message.trim(), calls: [], text: '', done: false, began: Date.now() }
    turns.push(turn)
    setSending(true)
    drawLog()
    announce('Genie is working on it.')
    controller = new AbortController()
    let frame = 0
    const redraw = () => { cancelAnimationFrame(frame); frame = requestAnimationFrame(() => root.isConnected && drawTurn(turn)) }
    const clock = setInterval(() => { if (!turn.text) redraw() }, 1000)
    try {
      const finished = await streamTurn({
        message: turn.user, conversationId, signal: controller.signal,
        onEvent: (event) => {
          if (event.type === 'conversation') { conversationId = event.conversationId; turn.heard = true }
          else if (event.type === 'tool_call') { turn.calls.push({ ...event.call }); if (ACTIVITY[event.call.name]) announce(`${ACTIVITY[event.call.name][0]}…`) }
          else if (event.type === 'tool_result') {
            const call = turn.calls.find((c) => c.id === event.call.id)
            if (call) Object.assign(call, event.call)
            if (event.call.ok && ['add_to_cart', 'update_cart_item', 'clear_cart'].includes(event.call.name)) turn.changedCart = true
          } else if (event.type === 'delta') turn.text += event.text
          else if (event.type === 'cart') { turn.cart = event.cart; setCart(event.cart) }
          else if (event.type === 'preview') turn.preview = event.preview
          else if (event.type === 'error') turn.error = plainError(event.error)
          else if (event.type === 'done') {
            Object.assign(turn, { done: true, text: event.reply, preview: event.preview, cart: event.cart ?? turn.cart })
            // The server's own questions are not streamed as steps; their buttons depend on them.
            turn.calls.push(...event.toolCalls.filter((c) => SERVER_NOTES.has(c.name) && !turn.calls.some((known) => known.id === c.id)))
            turn.secondYes = event.preview && event.toolCalls.some((c) => c.name === 'place_order')
            if (event.order) { turn.orderId = event.order.id; loadTracking(); turn.celebrate = true }
            if (event.cart) setCart(event.cart)
            // The rest of the app shows and filters by the profile.
            if (event.toolCalls.some((c) => c.name === 'profile_saved')) backend.me().then(setUser, () => {})
            if (event.preview) tabMemory.set(`chat.${event.preview.confirmationId}`, conversationId)
          }
          redraw()
        },
      })
      if (!finished) {
        announce('Connection lost. Reconnecting.')
        if (!(await recover(turn))) turn.error = 'The connection dropped before Genie finished. Your cart is safe.'
      }
    } catch (error) {
      if (error.name === 'AbortError') return
      turn.error = plainError(error)
      if (error.code === 'CONVERSATION_NOT_FOUND') conversationId = null
    } finally {
      clearInterval(clock)
      cancelAnimationFrame(frame)
      if (root.isConnected) {
        setSending(false)
        drawLog()
        if (turn.celebrate) { splash(log.querySelector('.turn:last-child :is(.track-card, .order-placed, .lamp-mark)')); turn.celebrate = false }
        announce(turn.error ?? turn.text)
        if (conversationId && location.hash !== `#/genie/${conversationId}`) history.replaceState(null, '', `#/genie/${conversationId}`)
        loadConversations()
        if (window.innerWidth > 900) box.focus()
        if ((spoken || speakReplies) && turn.text && !turn.error) speak(turn.text).catch((error) => toast(error.message, 'error'))
      }
    }
  }

  /** Speak, pause, and the words are sent. The reply is then read back. */
  function toggleMic(button) {
    if (listening) return listening.stop()
    stopSpeaking()
    const label = (text) => { box.placeholder = text; announce(text) }
    const finish = () => {
      listening = null
      button.setAttribute('aria-pressed', 'false')
      box.placeholder = REST
    }
    button.setAttribute('aria-pressed', 'true')
    label('Listening… pause when you’re done')
    listening = listen({
      onWorking: () => label('Got it. One moment…'),
      onError: (message) => { finish(); toast(message, 'error') },
      onText: (text) => {
        finish()
        if (!root.isConnected) return
        if (text) send(text, { spoken: true })
        else toast('We didn’t hear anything. Please try again or type.')
      },
    })
  }
  // Browsers that cannot size the box to its text by themselves.
  const grow = () => { if (!CSS.supports('field-sizing', 'content')) box.rows = Math.min(5, box.value.split('\n').length + Math.floor(box.value.length / 60)) || 1 }
  const submit = () => {
    if (sending) return
    const message = box.value
    box.value = ''
    grow()
    send(message)
  }

  drawHistory()
  drawLog()
  drawCart()
  loadConversations()
  backend.suggestions().then((result) => { ideas = result; if (root.isConnected && turns.length === 0) drawLog() }, () => {})
  voiceSupport().then(({ input, output }) => {
    root.querySelector('[data-action=mic]').hidden = !input
    root.querySelector('[data-action=speaker]').hidden = !output
  })
  const stops = [
    subscribe(() => { drawCart(); if (turns.length > 0) drawLog({ stick: false }) }),
    onReconnect(loadTracking),
    onOrderUpdate((event) => {
      const known = turns.filter((t) => t.orderId === event.order.id)
      known.forEach((t) => { t.tracking = event })
      // Ordered from the cart or another app while this chat is open: show it here as well.
      if (known.length === 0 && event.order.status === 'PLACED' && turns.length > 0 && !sending) turns.push({ orderId: event.order.id, tracking: event, calls: [], done: true })
      drawLog({ stick: false })
      announce(`${event.order.restaurantName}: ${STATUS[event.order.status].title}`)
    }),
  ]
  if (id) {
    backend.conversation(id).then((c) => { turns = fromSaved(c.messages); loadTracking() }, (error) => { loadError = error; conversationId = null })
      .finally(() => { loading = false; if (root.isConnected) drawLog() })
  }
  // Opened with a suggestion from Explore: it is put in the box, and sent only when the customer says so.
  const ask = query.get('ask')
  if (ask) { box.value = ask.slice(0, 2000); grow(); box.focus({ preventScroll: true }) }
  log.addEventListener('scroll', showLatest, { passive: true })
  const onKey = (event) => {
    if (event.key === 'Enter' && !event.shiftKey && !event.isComposing) { event.preventDefault(); submit() }
  }
  box.addEventListener('keydown', onKey)
  box.addEventListener('input', grow)
  // Redraws must not close a trace someone has opened.
  log.addEventListener('toggle', (event) => { const t = turns[event.target.dataset?.turn]; if (t && Boolean(t.traceOpen) !== event.target.open) { t.traceOpen = event.target.open; drawTurn(t) } }, true)
  const closeHistory = () => { if (!roomForHistory() && earlier()?.open) { earlier().open = false; return true } }
  const onPress = (event) => { if (!event.target.closest('.earlier')) closeHistory() }
  const onEscape = (event) => { if (event.key === 'Escape' && closeHistory()) earlier().querySelector('summary').focus() }
  document.addEventListener('click', onPress)
  document.addEventListener('keydown', onEscape)
  const change = async (el, by) => {
    const { action, id: dish } = el.dataset
    await stepQuantity(el, by)
    drawLog({ stick: false })
    log.querySelector(`[data-action="${action}"][data-id="${dish}"]`)?.focus({ preventScroll: true })
  }
  const off = onActions(root, {
    send: submit,
    starter: (el) => send(el.textContent),
    answer: (el) => send(el.textContent),
    latest: () => toEnd('smooth'),
    again: () => { const failed = turns.pop(); send(failed.user) },
    mic: toggleMic,
    speaker: (el) => {
      speakReplies = !speakReplies
      tabMemory.set('speak', speakReplies ? 'on' : null)
      el.setAttribute('aria-pressed', String(speakReplies))
      if (!speakReplies) stopSpeaking()
      toast(speakReplies ? 'Replies will be read aloud' : 'Replies won’t be read aloud')
    },
    yes: () => send('Yes, place it'),
    // The card turns over, and the keyboard goes with it to the button on the other side.
    flip: (el) => {
      const { card } = el.dataset
      if (!turned.delete(card)) turned.add(card)
      drawLog({ stick: false })
      log.querySelector(`.face:not([inert]) [data-card="${card}"]`)?.focus({ preventScroll: true })
    },
    new: () => { if (location.hash === '#/genie') { conversationId = null; turns = []; loadError = null; drawHistory(); drawLog() } else location.hash = '#/genie' },
    add: (el) => adding(el, async () => {
      const { dish, restaurant, place, name } = el.dataset
      await addDish({ restaurantId: restaurant, restaurantName: place, dishId: dish, name })
      // The button has become a quantity control; keep the keyboard where it was.
      if (document.activeElement === document.body) log.querySelector(`[data-action=more][data-id="${dish}"]`)?.focus({ preventScroll: true })
    }),
    less: (el) => change(el, -1),
    more: (el) => change(el, 1),
  })
  return () => { controller?.abort(); listening?.cancel(); stopSpeaking(); stops.forEach((stop) => stop()); off()
    document.removeEventListener('click', onPress); document.removeEventListener('keydown', onEscape) }
}
