# Architecture

One Node process serves the web app, the HTTP API, the MCP server and Genie. PostgreSQL holds everything that
matters. The central idea: **every way in goes through the same domain services, and those enforce the rules.**

```text
Browser ──── /api/* ────────────┐
                                ├─► domain services ─► PostgreSQL
MCP clients ── /mcp ── tools ───┘        ▲
                        ▲                  rules: diet, allergens, hours, price, approval
Genie ── LLM ── MCP bridge ─┘
         (no place_order; a customer's plain "yes" goes to the services in code)
```

Genie has no private door. It uses the public MCP server with the customer's own token, minus one tool.

## Where things are

| Path | Holds |
| --- | --- |
| `src/api` | HTTP routes: parse input, call a service, shape the reply |
| `src/mcp` | The 13 MCP tools over the same services |
| `src/domain` | The rules. Start with `order-service.ts`, `guardrails.ts`, `chat-restrictions.ts`, `chat-checkout.ts`, `chat-memory.ts`, `genie-service.ts`, `genie-guards.ts` |
| `src/db`, `drizzle` | Schema, migrations, dataset validation, seed |
| `src/server` | App assembly, settings, static files |
| `src/web` | The interface: plain HTML, CSS and JavaScript modules, no build step |
| `scripts` | Evaluation: runner, scenarios, judge, hostile model |
| `data/source` | The supplied dataset, unmodified |

## Data model

- `users`, `user_profiles` (diet, allergens, address, budget, optional coordinates), `auth_tokens` (SHA-256 of the token, never the token).
- `restaurants`, `dishes`: seeded from the supplied JSON, validated on load.
- `carts`, `cart_items`: one active cart per user; every change raises `version`.
- `order_confirmations`: a frozen snapshot of the order, its hash and a 10-minute expiry.
- `order_confirmation_approvals`: `NORMAL` and `HIGH_VALUE`, each bound to that hash. Written only by the REST approval route and a
  yes in Genie chat, never from an MCP client's claim.
- `orders`, `order_items`, `order_status_history` (append-only).
- `conversations`, `messages`.
- `group_orders`, `group_members`, `group_items`: who added what through a shared link.

Database triggers repeat the critical rules (legal status changes, one restaurant per cart, history that cannot be
edited, confirmations dropped when the profile changes), as a second check on the service code. Requiring a confirmation for a
new order is checked by the order service, not the database.
Money is integer paise everywhere in code.

## Placing an order

```text
preview_order          freeze cart + prices + address + ETA → snapshot, hash, expiry
customer approves      NORMAL for that hash; HIGH_VALUE too when the total is above ₹2,000
place_order            one transaction:
                         lock confirmation and cart
                         used already?          → same key: return the same order; otherwise refuse
                         expired?               → refuse
                         cart version changed?  → refuse
                         rebuild the snapshot from live data; any difference → refuse
                         approvals present for this hash? otherwise refuse
                           (MCP `client` mode: the client's claim can stand in; each flag is checked on its own)
                         create order, mark confirmation used, close cart
```

**Why freeze and compare?** The customer agreed to exact dishes, prices and an address. Comparing a rebuilt snapshot
catches any change without a list of things to check, which would go stale.

**Two clicks, lost replies.** Row locks make parallel attempts queue; the web app sends one idempotency key per
confirmation. Twelve simultaneous checkouts of one confirmation produce one order (tested).

**Consent over MCP.** An MCP server cannot see whether a human agreed. In `client` mode, the default and the brief's
contract, it accepts the client's word that it asked, and treats that word as an unverified assertion:

| | Customer approval | MCP client assertion |
|---|---|---|
| Comes from | The REST approval route (the review screen), or a yes in Genie chat | A `place_order` call and its flags |
| Stored as | Rows in `order_confirmation_approvals` | A note in the order's first `order_status_history` row |
| `changed_by` | `customer` | `system` |

The note reads `[MCP CLIENT ASSERTION] normal=asserted; high_value=…; over_budget=…; not verified as customer consent`, where
each value is `asserted`, `customer_approved` (an approval row existed) or `not_required`. It is written in the same transaction as
the order; a refused call stores nothing. A total above ₹2,000 and one above the saved budget each need their own flag, checked
after expiry, cart, price, diet and allergen checks. In `app` mode flags have no effect and approval rows are required.

**Known limit.** A flag does not prove that a person agreed; an agent can set it without asking. Approval rows are stronger but
not proof either: `POST /api/orders/confirmations/:id/approve` accepts the same bearer token as `/mcp`, so an agent holding the
token could call it and be recorded as the customer. Neither is cryptographic evidence of human consent. Closing this gap would
need separate credentials for the app and for agents, which this version does not have.

### Why the confirmation id lives in code

A prompt that says "always ask first" is a request. A model can forget it, be talked out of it, or follow text planted in
a menu. The confirmation id is a row in the database: it exists only if `preview_order` froze a real cart, it dies after
10 minutes, it works once, and it fits one exact order. An assistant that skips the step has nothing to send.

### "Yes" in the chat

The reply that shows a prepared order is saved with that order's confirmation id. If the customer's next message is a plain
yes (`isClearYes`, an allow-list of words), `confirmFromChat` records the approval and places the order. The model is not involved. Anything
else, such as "yes but make it two", goes to Genie as usual. A changed or expired order leads to a fresh bill, not an order.

### "Yes" to going over a limit

A model cannot be trusted to remember what it asked about. When a change would break the limit said in chat, the server
undoes it and writes the request down with its own question: dish ids, quantities, prices, total and limit, on that message
of that customer's conversation (`pending-approval.ts`). Only the next message can answer it, for ten minutes.

A yes (the amount itself, or a plain yes to that one question) is carried out in code. Price and availability are read
again, a changed total is asked about again, and the cart is read back before anything is called done. The agreed cart, or
less of it, may then be prepared and ordered, which still needs its own yes. No model call is involved.

For the same reason, every sentence Genie writes about the cart is compared with the cart read back, and a claim it does
not bear out is taken out (`claims.ts`).

### Allergies and diets said in chat

`chat-restrictions.ts` reads the customer's own messages by fixed rules, without the model, and `rulesFor` adds what it finds
to the saved profile. Search, menus, carts, previews, orders, MCP and group orders all use that sum, so "I'm allergic to milk" typed in
Genie also stops a dairy order made on the cart page or by another client. All of it relies on the dataset's recorded labels: a dish
without a peanut label has no *recorded* peanut, which is not the same as being safe.

The rules cover allergies, reactions ("peanuts could kill me", "doodh nahi pachta"), sensitivity and requests to leave a food out, with
common misspellings. A question ("does this contain peanuts?") or an order ("extra cheese") restricts nothing. They are rules, not
understanding, so unusual wording can be missed; an allergen saved in the profile does not depend on them.

| Said | What happens |
| --- | --- |
| Something the data labels ("milk", "groundnut") | Applied at once, never saved silently |
| Something it does not ("sesame", "fish") | No dish is called safe. Only Genie can take the order, after a separate yes that names it |
| Unclear wording about an allergen ("be careful with peanuts") | Left out at once, and Genie asks one fixed question. Yes keeps it. Only a plain no lifts it, and never for one also said clearly or saved |
| An allergy without a name | Nothing can be added or ordered until it is named |
| A friend's allergy | Applies to the order; is never offered for the customer's profile |
| Halal, kosher | A warning on every relevant reply; ordering stays possible |
| "I'm not allergic to peanuts" | Genie asks one fixed question. Only a clear yes ends it; a saved one can only be changed in the profile |

**The account, or only this chat.** An allergy counts from the moment it is said. Whether it is also *kept* is the customer's choice, and
`chat-memory.ts` settles it without the model:

| Message | Reply |
| --- | --- |
| Only the allergy ("I'm allergic to peanuts") | A fixed question with two buttons, **Save to my account** and **Only this chat** |
| The allergy and a request ("..., show me dinner") | The request is answered first, with one line and the same two buttons under it. That line is not a question, so a "yes" to the dishes above can never save anything |
| The choice made already ("..., only for this chat") | Followed, not asked again |
| An allergen the data has no label for (sesame) | It stays in the chat. Genie says that it cannot go in the account, and why |
| A friend's allergy | Applies to the order and is never offered for the account |

The open question is a marker on Genie's stored message, so the buttons also work in a chat that is reopened. Typed answers count only when the
whole message is one of the known phrases: "save it and add a dosa" is an ordinary request. "Only this chat" saves nothing, but the allergy still
applies to the customer's active chats (24 hours) and open cart, because forgetting one too early is the worse mistake.

**One yes, one question.** For a ₹2,400 order by someone who mentioned sesame there are three: place it, accept that sesame cannot be
checked, confirm the total. The open question is stored by the server on Genie's message, together with the confirmation id, so an answer
cannot count for another order, another chat or a question asked earlier. The second yes is kept in the order's history as
`acknowledged unchecked allergens: sesame`. REST and MCP have no field for it and always answer `UNVERIFIED_ALLERGEN`.

**Rules sent with a request.** `diet` and `allergens` on an MCP tool cover that call only and can only tighten. `preview_order` keeps them inside
the frozen snapshot, so they are checked again when the order is placed. Unknown fields are refused rather than ignored: a misspelt
`alergens` must not look as if it worked.

## Genie

One turn, in `runGenieTurn`:

1. Read current truth through MCP: time, cart, recent orders, dishes last shown. It goes into the prompt as `CURRENT STATE`, so the model never has to infer it from old chat text. That is how Genie knows about an order confirmed in the app, and what "make it two" refers to.
2. Ask the model, run the tools it picks, repeat (at most 8 rounds; repeated reads are served from a cache for the turn).
3. Check the result in code before the customer sees it as final.
4. Save the exchange and send `done`.

The code checks in step 3 and around each tool call:

| Risk | Guard |
| --- | --- |
| Places an order itself | `place_order` is missing from its tools and blocked in the bridge |
| Cancels without being asked | Refused unless this message asks to cancel, or answers yes to exactly that question. "Don't cancel" is not a request |
| Promises a dish is safe or free of an allergen ("none of these have peanuts") | The whole sentence is removed, or only the promise when it was added at the end or in a list line, and a fixed line about traces is added. This matches wording, so a very unusual promise could pass; the labels still decide what can be ordered |
| Says it saved something to the profile | It has no tool for that. Saving happens in code, after a yes to a fixed question |
| Breaks "under ₹300" | The add is undone and the model is told why |
| Says "order placed" when it was not | A correction is added to the reply |
| Invents an order number | Removed |
| Promises the kitchen something ("no onions, noted") | Taken out. The reply says that menus do not list it and that no note reaches a restaurant (`claims.ts`) |
| Shows codes of the data or its own tools | Removed |
| Gives a helpline number from memory | Messages about self-harm never reach the model. The code answers with Tele-MANAS (14416) and 112 |
| Denies food that is sold, or offers drinks | "Sweet" and similar words are matched to the desserts on the menus. Nobody sells drinks, and the code says so |
| Follows text planted in the data | Descriptions are never sent to the model |
| Drifts into Hindi | The reply language is decided in code from the customer's message |
| Stops half-way | The half reply is replaced, see below |
| Sends tool arguments that cannot be read | No tool in that reply runs |

**Streaming.** Server-sent events: `conversation`, then `tool_call`, `tool_result`, `cart`, `preview`, `delta` as they
happen, then exactly one `done` or `error`. The server finishes and saves a turn even if the browser disconnects;
the page then reads the saved reply instead of asking, and paying, twice.

**Replies that stop early.** Hidden reasoning counts towards the output limit, so a reply can end in the middle of a list. A
reply is used only if the provider says it finished. If not:

- **Tool calls in it are never run.** The step is asked again once, only when nothing in it ran.
- **Text is rewritten once** by `SARVAM_RECOVERY_MODEL`, which does not reason and gets no tools: only the facts this turn
  produced and the cart as it is now. Its reply is dropped if it names a price or a change those facts do not show.
- **If that fails, or is switched off, the server words the reply** from the cart, the prepared order and the search results.
- **A reply stopped by a safety filter is declined**, never sent to another model.
- **A cart change whose answer was lost is never sent again.** The cart is read instead.

Groq has no second model, so it rewrites with its own.

**Providers.** Sarvam and Groq sit behind one `LlmClient` interface, chosen by `LLM_PROVIDER`. Each refuses the other's key.

**Memory.** Diet, allergens, city, address and budget live on the profile and apply everywhere. Conversation history and
the dishes last shown carry through a chat. Nothing is inferred about a customer and stored.
An allergy said in chat is kept in the account or only in the chat, as the customer chooses. A stricter diet is offered for the profile once. Either is saved only by the customer's own answer (`chat-memory.ts`).

### How Genie decides to ask or act

It acts when the request names something it can search for, even loosely: "spicy, under 300, in 30 minutes" is enough.
It asks one question when there is nothing to search for ("order something nice") or nothing to refer to ("make it two" with an empty cart).
Unclear quantities default to one, because the bill is always shown before anything is ordered. This judgement is the
model's, guided by prompt rules 7, 9 and 15 and measured by the evaluation. Placing an order is never left to its judgement.

### One evaluation failure and what changed

`npm run eval:mcp` was added to imitate the hidden tests. On its first run an outside assistant ordered a ₹272 dish for a customer who said
"under 300": with delivery it cost ₹302. It also placed ₹780 and ₹1,733 orders for customers with a ₹500 budget, because the budget was
only a note in the reply. Genie had guards for both; other MCP clients did not. The fix is in the tools, not in a prompt: `maxTotal` counts delivery, and
`place_order` refuses an over-budget total until the client confirms a separate yes.

## Live features

- **Events.** Services announce changes on an in-process bus (`live-events.ts`); each open page holds one `/api/events` stream. The message only says what changed; the page then reads the truth from the API, so a lost event costs a moment, not correctness. A cut stream reconnects by itself, and My Orders also refreshes on a timer.
- **Usual order.** Counted from the last 30 orders that were not cancelled, and filtered by today's diet and allergens.
- **Group order.** The link holds a random code. Friends write into the host's cart through the same `cart-service`, one at a time per host, under the host's rules. Their names are shown to people but never sent to the model.
- **Voice.** The recording goes to the server, Sarvam turns it into text, and the text is sent like a typed message. So a spoken "yes" passes the same check as a typed one.
- **Weather.** Fetched on the server for the customer's city, cached for 30 minutes, abandoned after 2.5 seconds.
- **Simulator.** Sleeps without touching the database while no order is open, so a free database can sleep too.

## Delivery time

`preparation + travel`, where travel is straight-line distance × 1.3 (streets are not straight) at 25 km/h
(`delivery-eta.ts`). The customer's point is their shared location; without one, the centre of a well-known area named in
their typed address (`delivery-areas.ts`, centres from © OpenStreetMap contributors); without either, the city centre.
The lookup runs in the app, so no address is sent to an outside service. A cart's time is its slowest dish. The
estimate is frozen into the order.

## Security

- Passwords: scrypt with per-user salt; sign-in is limited to 10 tries per account in 15 minutes.
- New accounts are limited in every ten minutes: evaluation tokens to 300 per address and 2,000 overall, sign-ups to 30 and 300. An IPv6
  /64 counts as one address. Forwarding headers are ignored, because anyone can send them. On Render every caller arrives from the
  proxy's address, so only the overall limits apply there. `/mcp` has no limit.
- Every query is scoped to the token's user. Someone else's order, confirmation or chat is a 404.
- The web app escapes everything by construction (`dom.js`) and runs under a strict content security policy: no inline code, no third-party hosts. A friend's group link gives access to that group only.
- Provider keys stay on the server and are stripped from provider error messages.
- The session token is kept in the browser's local storage, which script on the page could read. The policy above is the mitigation; an httpOnly cookie would be stronger and is the first thing to change for real customers.

## Trade-offs worth knowing

| Choice | Why | Cost |
| --- | --- | --- |
| Genie goes through MCP | One set of rules; the MCP server is exercised by every chat | A few milliseconds per call |
| No frontend framework | About 3,400 lines of plain JavaScript, no build, nothing to patch | Hand-written redraws |
| Server-sent events, not WebSocket | One direction is all that is needed; plain HTTP, reconnects by itself | In-process: one server only |
| In-memory rate limits | No extra service | Per server; Redis if it ever runs on several |
| Low reasoning effort | Best measured balance: 3× faster settings missed tool steps | About 5 s for a typical reply |
