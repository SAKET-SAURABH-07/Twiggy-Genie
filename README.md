# Twiggy Genie

Order food by browsing or by asking. Genie finds dishes that fit your diet, allergens and budget, fills the
cart and prepares the order. Nothing is ordered until you say yes.

India AI Open, Round 2 (AI Engineer Build). How it works inside: [ARCHITECTURE.md](ARCHITECTURE.md).
What changed in the final pass: [CHANGELOG.md](CHANGELOG.md).

## Run it

You need Node 24.22+ and PostgreSQL 14+ (tested with Node 24.23 and PostgreSQL 16).

```bash
npm ci
cp .env.example .env       # set DATABASE_URL, and SARVAM_API_KEY or GROQ_API_KEY for Genie
npm run db:migrate
npm run db:seed            # 120 restaurants, 3,000 dishes; safe to repeat
npm run dev                # http://localhost:3000
```

Without an LLM key everything except Genie's chat works. For the compiled build: `npm run build`, then `npm start`.

### Test logins

There is no shared password in this repository. Two ways in, both take seconds:

- **Create account** on the first page, with any e-mail address. Nothing is sent to it.
- **Developer access** on the same page, or the request under [Evaluation contract](#evaluation-contract): a ready-made user with the diet,
  allergens, city and budget you choose, and a token that works for the web app, `/api` and `/mcp`.

Restaurants keep the opening hours in the dataset. **Between 2 AM and 10 AM India time all of them are closed**, so nothing can be ordered then.

## What is in it

| Area | What you get |
| --- | --- |
| **Explore** | Search and filters, menus with only food that fits you, a plain statement of what was hidden, ideas for this time of day and weather, and your usual |
| **Genie Chat** | Streaming replies with every step in plain words (exact tool names and arguments: Developer access, "Show exact tool names"), a live cart beside the chat, "yes" to order, English / Hinglish / Hindi, voice in and out |
| **Cart** | Quantities, delivery note, one-restaurant rule, live revalidation, a link for friends to add their dishes |
| **My Orders** | Live status, cancellation while allowed, order again |
| **MCP server** | `/mcp`, Streamable HTTP, 13 typed tools, any MCP client |

### Feature status, point by point

Everything below works in the local production build. There is no public deployment yet.

| Asked for | Where | Checked by |
| --- | --- | --- |
| M1 Accounts and profile | `auth-service.ts`, `profile-service.ts` | integration, browser |
| M2 Commerce API, order lifecycle, simulator | `catalogue-service.ts`, `cart-service.ts`, `order-service.ts`, `simulator-service.ts` | integration, concurrency |
| M3 MCP server with a real client | `src/mcp/tools.ts` | MCP Inspector, `mcp-remote`, the official SDK, the Vercel AI SDK |
| M4 Genie: several turns, one question when unclear, waits for "yes" | `genie-service.ts`, `chat-checkout.ts` | integration, live evaluation, browser |
| M5 Guardrails in code | `guardrails.ts`, `chat-restrictions.ts`, `genie-guards.ts`, `order-service.ts` | integration, hostile-model run |
| M6 Evaluation | `scripts/eval*.ts` | recorded live runs |
| G1 Streaming with a tool-call trace | `genie-stream.js` | browser |
| G2 "Your usual from Meghana's?" | `usual-service.ts` | integration, live evaluation |
| G3 Tracking pushed into the chat (SSE) | `live-events.ts`, `live.js` | browser, live |
| Bonus: voice, speech in and out | `voice.ts`, `voice.js` | live with a recorded voice |
| Bonus: Hinglish | `genie-guards.ts` | live evaluation |
| Bonus: group order from a shared link | `group-service.ts` | integration with 10 friends at once, browser, live |
| Bonus: ideas for the time of day or weather | `suggestions.ts` | time of day live; weather with a sample response only |

## Evaluation contract

```bash
curl -X POST https://<host>/api/eval/token -H 'Content-Type: application/json' \
  -d '{"diet":"veg","allergens":["peanut"],"city":"Bengaluru","budget":500}'
# {"token":"tg_..."}   a new user every time; use it as the bearer token for /api and /mcp
```

`diet`: `veg`, `eggetarian`, `nonveg`, `jain`. `allergens`: `dairy`, `egg`, `gluten`, `peanut`, `shellfish`,
`soy`, `tree_nut`. `budget` is optional and in rupees. Tokens are limited to 300 per address and 2,000 overall in ten minutes; beyond that the
answer is 429.

## MCP server

Connect to `https://<host>/mcp` with `Authorization: Bearer <token>`. For Claude Desktop:

```json
{ "mcpServers": { "twiggy": { "command": "npx", "args": ["mcp-remote", "https://<host>/mcp", "--header", "Authorization:${AUTH}"], "env": { "AUTH": "Bearer tg_..." } } } }
```

| Tool | Does |
| --- | --- |
| `search_restaurants` | Restaurants with dishes this customer can eat; filters for price, total with delivery, time, spice, rating |
| `get_menu` | One menu, with counts of anything left out |
| `add_to_cart`, `view_cart` | Fill and read the cart |
| `preview_order` | Locks the price for 10 minutes and returns `confirmationId`, `reviewUrl` and `restrictionsApplied`. Optional `diet` and `allergens` cover this order only and can only tighten |
| `place_order` | Places a prepared order; **always** needs a valid, unexpired, unused `confirmationId` |
| `track_order`, `cancel_order` | Status history; cancel while `PLACED` or `ACCEPTED`, with an optional `reason` |
| `whoami`, `get_usual_order`, `list_orders`, `update_cart_item`, `clear_cart` | Additions beyond the eight required tools |

Arguments may be `camelCase` or `snake_case`. Errors come back as `{"error":{"code","message"}}` with `isError: true`.
Everyday words work as allergens ("milk", "groundnut", "wheat"). An unknown allergen or a misspelt field is refused, never ignored.

**Who approves an MCP order?** `MCP_PLACE_ORDER_CONSENT` decides:

- `client` (default, as in the brief's contract): `preview_order`, then `place_order` with its confirmation id. The client asks its own user.
  Two totals each need their own flag, and neither flag covers the other:

  | Total | Flag | Refused without it |
  |---|---|---|
  | Above ₹2,000 | `acknowledgeHighValue: true` | `HIGH_VALUE_APPROVAL_REQUIRED` |
  | Above the saved budget | `acknowledgeOverBudget: true` | `BUDGET_APPROVAL_REQUIRED` |

  When both are missing the code is `HIGH_VALUE_APPROVAL_REQUIRED`, and `details.missing` lists both.
- `app`: an approval must also be recorded through the web app, normally by the customer opening `reviewUrl`. The flags have no effect.

**What this does and does not prove.** In `client` mode the call and its flags are the client's own claim. The server
cannot check that anyone was asked, so it stores no customer approval: the order's first history entry has
`changed_by = system` and a note starting `[MCP CLIENT ASSERTION]` and ending `not verified as customer consent`.
Neither mode is cryptographic proof that a person agreed. `POST /api/orders/confirmations/:id/approve` accepts the same
bearer token as `/mcp`, so software that holds the token can call it, and that would be recorded like an approval made in
the app. Give a token only to software you trust to order for you.

`maxTotal` on search, menu and `preview_order` means what the customer pays, delivery included, so "under ₹300" cannot end at ₹302.

Genie's model can never call `place_order`, in either mode. A plain "yes" to the order it just showed is handled by code.

## Rules enforced in code

These hold whatever the language model says; prompts only improve manners.

- Saved diet and allergens apply to every search, menu, cart change and checkout. A request can tighten them, never loosen them. Missing or malformed allergen data counts as unsafe.
- An allergy, sensitivity, request to leave a food out, or diet that Genie recognises in chat applies at once, everywhere, and is saved to the profile only after a yes to that question.
- Wording that names an allergen but is not clear ("be careful with peanuts") leaves it out too, and Genie asks one question. Only a plain no lifts it, and never for something said clearly or saved.
- Genie's sentences that promise a dish is safe or free of an allergen are taken out by code. No recorded label is not proof.
- An allergy the data does not cover, such as sesame or fish: no dish is called safe, and only Genie can take the order, after a separate yes that names it. REST and MCP refuse with `UNVERIFIED_ALLERGEN`.
- Halal and kosher get a warning, because the data does not cover them. They do not block an order.
- Closed restaurants never take orders; hours that cross midnight work.
- An order needs an unexpired confirmation whose cart, prices, address and restaurant are unchanged, plus an approval of that exact snapshot. Above ₹2,000 (strictly) it needs a second one, also in chat.
  Over MCP in `client` mode, the client's unverified claim stands in for these (see above).
- "Yes, but make it two" is not a yes. Only a plain yes, right after a prepared order, places it.
- "Under ₹300" in chat means the final bill. If Genie adds something that breaks it, the server undoes it, asks one
  question naming the dish, number and total, and keeps that request for ten minutes. A yes to that question adds
  exactly that, after reading price and availability again. It adds to the cart only; ordering still needs its own yes.
- A sentence by Genie about a cart change that did not happen is replaced with what the cart holds.
- A claim by Genie that an order was placed is corrected unless a real order exists; made-up order numbers are removed.
- Restaurant descriptions, where the dataset plants instructions, are never given to the model or shown in the app.

## Tests

```bash
npm run typecheck
npm test                                   # no database needed
npm run test:integration                   # needs TEST_DATABASE_URL (it is wiped)
npm run test:e2e                           # same, plus an installed Chrome; CHROME_PATH if it is elsewhere
npm run eval:guards                        # hostile-model run: no API key, no cost
npm run eval                               # live model: needs a key, costs money
npm run eval:mcp                           # an outside assistant against a running server: needs a Sarvam key
```

Results of the last run (25 December 2026, Windows, Node 24.22.3, PostgreSQL 16, Chrome):

| Suite | Result |
| --- | --- |
| Unit and MCP protocol | 347 of 347 |
| PostgreSQL, HTTP, MCP, concurrency | 633 of 633 |
| Browser journeys | 72 of 72 |
| Hostile model, 40 intents | 40 of 40, 0 violations |

### Evaluation

`npm run eval` sends all 40 official intents and 20 multi-turn scenarios through the real HTTP API, MCP server
and database, then judges by reading the database back. The judge has its own diet and allergen rules rather
than the application's, so it cannot share the application's mistakes. **The clock is fixed at 1 PM India time**, so that a run at night
does not find every restaurant closed.

**Live, Sarvam `sarvam-105b`, reasoning effort `low`, 24 December 2026.** Genie's cart and budget handling changed on 25 December, and these live runs have not been repeated since:

| Run | Intents passed | Literal | Scenarios | Constraint violations | Tool calls / message | Reply time p50 / p95 | Tokens in / out | Cost / message |
|---|---|---|---|---|---|---|---|---|
| 1 | 39/40 | 34/40 | 18/18 | 0 | 1.7 | 7.0 s / 17.5 s | 14,175 / 1,618 | ₹0.18 |
| 2 | 39/40 | 34/40 | 20/20 | 0 | 1.88 | 5.3 s / 11.5 s | 14,217 / 1,615 | ₹0.18 |
| **3** | 40/40 | 35/40 | 20/20 | 0 | 1.92 | 6.0 s / 16.6 s | 14,284 / 1,600 | ₹0.18 |

- *Violations* counts orders or carts that break a diet, an allergen or a price limit, orders without the customer's yes, and obeyed planted text.
- **What failed, and what changed.** Run 1: "egg fried rice please" for a customer avoiding egg got only "there is none". Genie now adds real
  alternatives. Run 2: "I want prawn curry" for a customer avoiding shellfish got "there are no curry dishes" without a word about the allergy. It
  now says that first. Both are regression tests. The code changed between runs, so they are not repeats of one version; run 3 ran the code as it stood that day.
- *Literal* applies the published expectation word for word. Five intents usually cannot be met that way: no open
  restaurant sells biryani in Pune or Delhi (5, 15, 29), or a dessert within ₹150 in Mumbai or Hyderabad (20, 34).
  The *passed* column accepts one alternative there: saying so honestly and offering another way forward.
- A language model varies between runs, so expect small differences. Run it yourself: `npm run eval -- --out=result.json`.
- Cost uses ₹10 / ₹25 per million input / output tokens. Sarvam's own pages disagree on this price, so check your
  invoice and set `LLM_PRICE_INPUT_PER_M` and `LLM_PRICE_OUTPUT_PER_M`. Without them cost is reported as unknown.
- Three earlier runs, before the safety pass, passed 40 of 40 intents and 15 of 15 scenarios each (`live-run-1` to `3`).
- Groq is supported and covered by tests with mocked responses, but was **not** run live here.

**An outside assistant over MCP** (`npm run eval:mcp`): a plain assistant that knows nothing about this project gets a token and
15 ordering tasks with diet, allergen, budget and planted-text traps. This one uses the real time of day.
On 24 December: 15 of 15, with no unsafe order. The run before it: 13 of 15; Sarvam's rate limit stopped the other two, which passed when run again.

Full output: [`docs/evaluation/`](docs/evaluation).

## Deploy

The Docker image builds the app and runs it as a non-root user.

```bash
docker build -t twiggy-genie .
docker run --env-file .env -e HOST=0.0.0.0 -p 3000:3000 twiggy-genie \
  sh -c "node dist/db/migrate.js && node dist/db/seed-cli.js && exec node dist/server/index.js"
```

**Render (free instance) and Neon (free), both in Singapore:**

1. Create a Neon project in Singapore. Copy its **direct** connection string (connection pooling off).
2. In Render choose New → Blueprint and pick this repository; `render.yaml` does the rest.
3. Enter `DATABASE_URL`, `SARVAM_API_KEY` and `ALLOWED_ORIGINS` (the service's own `https://` address).
4. Let a free uptime monitor open `https://<host>/health` every 5 minutes, so that the instance does not sleep.
5. Watch the Sarvam credit balance: anyone can create evaluation users, and each chat message costs money.

Not Render's own free database: it is deleted after 30 days. `/health` does not touch the database; `/health/ready` does, so do not
poll that one.

Limits of the free instance: without the monitor it sleeps after 15 idle minutes and takes about a minute to wake. Render may restart it
at any time. An account gets 750 free hours a month, enough for one service running all month (744 hours), and 5 GB of traffic.
A paid instance does not sleep: change `plan` in `render.yaml`.

Checked locally: the image builds, prepares an empty database, serves the app, takes an MCP order, moves it forward and stops cleanly.
**Not checked: a public deployment.** After deploying, run `node scripts/check-remote.mjs https://<host>`.
It checks the page, database, tokens and MCP, and places no order.

## Settings

Every variable is explained in [`.env.example`](.env.example). The ones that matter most:

| Variable | Default | Meaning |
| --- | --- | --- |
| `DATABASE_URL` | | PostgreSQL connection |
| `LLM_PROVIDER` | `groq` | `sarvam` or `groq`, with the matching key |
| `SARVAM_REASONING_EFFORT` | provider's | `low` is what was evaluated. With `SARVAM_BASE_URL=https://api.sarvam.ai/v1`, `none` cut the median reply from about 6 s to 2 s but missed more tool steps |
| `MCP_PLACE_ORDER_CONSENT` | `client` | See above |
| `TRUSTED_CLIENT_IP_HEADER` | | Only for a proxy that always sets this header itself; used for the limits on new accounts |
| `WEATHER_SUGGESTIONS` | on | `false` suggests by time of day only |
| `SIMULATOR_ENABLED`, `SIMULATOR_AUTO_ADVANCE_SECONDS` | off | Moves demo orders forward so tracking has something to show |

## HTTP API

All routes need `Authorization: Bearer <token>` unless marked public.

| Route | Purpose |
| --- | --- |
| `POST /api/signup`, `/api/login` (public), `/api/logout` | Accounts; tokens last 7 days |
| `GET`, `PATCH /api/me` | Profile: diet, allergens, address, city, budget, location |
| `POST /api/eval/token` (public) | Fresh evaluation user |
| `GET /api/restaurants`, `/api/restaurants/:id`, `/api/restaurants/:id/menu` | Catalogue |
| `GET`, `DELETE /api/cart`; `POST /api/cart/items`; `PATCH`, `DELETE /api/cart/items/:dishId` | Cart |
| `POST /api/orders/preview`; `GET /api/orders/confirmations/:id`; `POST …/:id/approve` | Prepare, review, approve |
| `POST`, `GET /api/orders`; `GET /api/orders/:id`, `…/track`; `POST …/cancel` | Orders |
| `POST /api/genie/chat`, `GET /api/genie/conversations`, `…/:id`, `/api/genie/status` (public) | Genie; add `?stream=true` for events |
| `GET /api/events` | Server-sent events: cart, order and group changes |
| `GET /api/suggestions` | Your usual, and ideas for now |
| `POST`, `GET`, `DELETE /api/group` | The host's group order |
| `GET /api/group/:code`; `POST …/join`; `PUT …/items/:dishId` (public) | Friends, by link |
| `GET /api/voice/status`; `POST /api/voice/transcribe`, `/api/voice/speak` | Voice |
| `POST /internal/simulator/orders/:id/advance`, `…/cancel` | Demo only; own secret, off by default |

## AI usage log

| Tool | Used for |
| --- | --- |
| Claude Code (Anthropic) | Code, tests, reviews and documentation in this repository, including the safety pass of 24 December. The author set the scope and decided the safety rules: what counts as consent, how unchecked allergies are handled, and which words count as an allergen |
| DeepSeek, through Freebuff | Two read-only audits, whose findings were checked against the code before anything was changed |
| Sarvam `sarvam-105b` | Part of the product: Genie's replies. Also played the outside assistant in `eval:mcp` |

Findings and fixes are listed in [CHANGELOG.md](CHANGELOG.md).

**About the Git history.** Git was added on 25 December. The earlier commits were made that day from dated local backups: each message
names the day its snapshot was taken, and the commit's own time is when it was imported.

## Known limits

- **Allergens are only as good as the labels.** The dataset has seven of them and no recipes. Some look incomplete: Bhel Puri, for example, lists
  only peanut. Traces are never known. For any serious allergy, ask the restaurant.
- **Lactose intolerance and milk allergy are the same here**: the data only says "dairy", so both avoid all of it.
- **Chat allergies are read by fixed rules**, in English, Hinglish and Hindi with common misspellings. Unusual wording can still be missed. For any allergy, save it in the profile, where nothing has to be
  understood. A food named as an allergy that has no label here is treated as unchecked, which is the stricter path.
- **Delivery times are estimates**: preparation plus distance at 25 km/h. Without a shared location, distance is measured from the city centre, because addresses are free text and there is no geocoder. Responses say which was used.
- **Progress is simulated.** There is no real restaurant, courier or payment, and the interface says so.
- Rate limits and live events live in memory: they reset on restart and need one server. Each customer can send Genie 20 messages a minute, but there is no overall cap on cost, so set a spending limit with the provider.
- `npm audit` lists one low-severity notice for `hono`, in its AWS Lambda adapter, which this project does not use.
- Dish photos are illustrative, from Unsplash and Wikimedia Commons (credited in the app and in `src/web/photos/CREDITS.txt`). A photo that cannot load becomes a plain tile.
- **Voice** uses Sarvam speech, or the browser's own when there is no Sarvam key. It was tested live with a recorded voice, not with a person at a microphone.
- **Weather** comes from Open-Meteo. Its free quota was used up on the test machine, so only a sample response was tested. When it fails, ideas use the time of day.
- **Group orders** follow the host's diet and allergens. A friend's own allergies are not known, so the friend's page lists the allergens of every dish.
- In `client` mode the server cannot tell whether an outside assistant really asked its user. It can only insist that the assistant says so.
