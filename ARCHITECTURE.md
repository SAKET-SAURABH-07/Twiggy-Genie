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
| `src/domain` | The rules. Start with `order-service.ts`, `guardrails.ts`, `chat-checkout.ts`, `genie-service.ts`, `genie-guards.ts` |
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
- `order_confirmation_approvals`: `NORMAL` and `HIGH_VALUE`, each bound to that hash.
- `orders`, `order_items`, `order_status_history` (append-only).
- `conversations`, `messages`.
- `group_orders`, `group_members`, `group_items`: who added what through a shared link.

Database triggers repeat the critical rules (legal status changes, one restaurant per cart, history that cannot be
edited, confirmations dropped when the profile changes), so a bug in one service cannot corrupt an order.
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
                         create order, mark confirmation used, close cart
```

**Why freeze and compare?** The customer agreed to exact dishes, prices and an address. Comparing a rebuilt snapshot
catches any change without a list of things to check, which would go stale.

**Two clicks, lost replies.** Row locks make parallel attempts queue; the web app sends one idempotency key per
confirmation. Twelve simultaneous checkouts of one confirmation produce one order (tested).

**Consent over MCP.** An MCP server cannot see whether a human agreed. In `client` mode, the default and the brief's
contract, it trusts the client to ask, records the approval with that origin, and refuses once when a total is above the saved
budget or ₹2,000, so the client has to go back to its user. In `app` mode it trusts nobody: the customer also approves
in the web app through `reviewUrl`.

### Why the confirmation id lives in code

A prompt that says "always ask first" is a request. A model can forget it, be talked out of it, or follow text planted in
a menu. The confirmation id is a row in the database: it exists only if `preview_order` froze a real cart, it dies after
10 minutes, it works once, and it fits one exact order. An assistant that skips the step has nothing to send.

### "Yes" in the chat

The reply that shows a prepared order is saved with that order's confirmation id. If the customer's next message is a plain
yes (`isClearYes`, an allow-list of words), `confirmFromChat` records the approval and places the order. The model is not involved. Anything
else, such as "yes but make it two", goes to Genie as usual. A changed or expired order leads to a fresh bill, not an order.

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
| Cancels without being asked | Refused unless this message asks to cancel |
| Breaks "under ₹300" | The add is undone and the model is told why |
| Says "order placed" when it was not | A correction is added to the reply |
| Invents an order number | Removed |
| Follows text planted in the data | Descriptions are never sent to the model |
| Drifts into Hindi | The reply language is decided in code from the customer's message |

**Streaming.** Server-sent events: `conversation`, then `tool_call`, `tool_result`, `cart`, `preview`, `delta` as they
happen, then exactly one `done` or `error`. The server finishes and saves a turn even if the browser disconnects;
the page then reads the saved reply instead of asking, and paying, twice.

**Providers.** Sarvam and Groq sit behind one `LlmClient` interface, chosen by `LLM_PROVIDER`. Each refuses the other's key.

**Memory.** Diet, allergens, city, address and budget live on the profile and apply everywhere. Conversation history and
the dishes last shown carry through a chat. Nothing is inferred about a customer and stored.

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
(`delivery-eta.ts`). The customer's point is their shared location, or the city centre when there is none. A cart's
time is its slowest dish. The estimate is frozen into the order.

## Security

- Passwords: scrypt with per-user salt; sign-in is limited to 10 tries per account in 15 minutes.
- Every query is scoped to the token's user. Someone else's order, confirmation or chat is a 404.
- The web app escapes everything by construction (`dom.js`) and runs under a strict content security policy: no inline code, no third-party hosts. A friend's group link gives access to that group only.
- Provider keys stay on the server and are stripped from provider error messages.
- The session token is kept in the browser's local storage, which script on the page could read. The policy above is the mitigation; an httpOnly cookie would be stronger and is the first thing to change for real customers.

## Trade-offs worth knowing

| Choice | Why | Cost |
| --- | --- | --- |
| Genie goes through MCP | One set of rules; the MCP server is exercised by every chat | A few milliseconds per call |
| No frontend framework | About 2,200 readable lines, no build, nothing to patch | Hand-written redraws |
| Server-sent events, not WebSocket | One direction is all that is needed; plain HTTP, reconnects by itself | In-process: one server only |
| In-memory rate limits | No extra service | Per server; Redis if it ever runs on several |
| Low reasoning effort | Best measured balance: 3× faster settings missed tool steps | About 5 s for a typical reply |
