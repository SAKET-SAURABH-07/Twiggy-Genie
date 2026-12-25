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

Open the address, then create an account, or use **Developer access** for a ready-made evaluation user.
Without an LLM key everything except Genie's chat works.

## What is in it

| Area | What you get |
| --- | --- |
| **Explore** | Search and filters, menus with only food that fits you, a plain statement of what was hidden, ideas for this time of day and weather, and your usual |
| **Genie Chat** | Streaming replies with a readable list of every tool call, a live cart beside the chat, "yes" to order, English / Hinglish / Hindi, voice in and out |
| **Cart** | Quantities, delivery note, one-restaurant rule, live revalidation, a link for friends to add their dishes |
| **My Orders** | Live status, cancellation while allowed, order again |
| **MCP server** | `/mcp`, Streamable HTTP, 13 typed tools, any MCP client |

### The brief, point by point

| Asked for | Where | Checked by |
| --- | --- | --- |
| M1 Accounts and profile | `auth-service.ts`, `profile-service.ts` | integration, browser |
| M2 Commerce API, order lifecycle, simulator | `catalogue-service.ts`, `cart-service.ts`, `order-service.ts`, `simulator-service.ts` | integration, concurrency |
| M3 MCP server with a real client | `src/mcp/tools.ts` | MCP Inspector, `mcp-remote`, the official SDK, the Vercel AI SDK |
| M4 Genie: several turns, one question when unclear, waits for "yes" | `genie-service.ts`, `chat-checkout.ts` | live evaluation, browser |
| M5 Guardrails in code | `guardrails.ts`, `genie-guards.ts`, `order-service.ts` | integration, hostile-model run |
| M6 Evaluation | `scripts/eval*.ts` | three recorded live runs |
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
`soy`, `tree_nut`. `budget` is optional and in rupees.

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
| `preview_order` | Locks the price for 10 minutes and returns `confirmationId` and `reviewUrl` |
| `place_order` | Places a prepared order; **always** needs a valid, unexpired, unused `confirmationId` |
| `track_order`, `cancel_order` | Status history; cancel while `PLACED` or `ACCEPTED` |
| `whoami`, `get_usual_order`, `list_orders`, `update_cart_item`, `clear_cart` | Additions beyond the eight required tools |

Arguments may be `camelCase` or `snake_case`. Errors come back as `{"error":{"code","message"}}` with `isError: true`.

**Who approves an MCP order?** `MCP_PLACE_ORDER_CONSENT` decides:

- `client` (default, as in the brief's contract): `preview_order`, then `place_order` with its confirmation id. The client asks its own user.
  Two cases are refused until the client confirms a separate yes: a total above the saved budget
  (`BUDGET_APPROVAL_REQUIRED`, then `acknowledgeOverBudget: true`) and one above ₹2,000
  (`HIGH_VALUE_APPROVAL_REQUIRED`, then `acknowledgeHighValue: true`).
- `app`: the customer must also open `reviewUrl` and approve in the web app.

`maxTotal` on search, menu and `preview_order` means what the customer pays, delivery included, so "under ₹300" cannot end at ₹302.

Genie's model can never call `place_order`, in either mode. A plain "yes" to the order it just showed is handled by code.

## Rules enforced in code

These hold whatever the language model says; prompts only improve manners.

- Saved diet and allergens apply to every search, menu, cart change and checkout. A request can tighten them, never loosen them. Missing or malformed allergen data counts as unsafe.
- Closed restaurants never take orders; hours that cross midnight work.
- An order needs an unexpired confirmation whose cart, prices, address and restaurant are unchanged, plus the customer's approval of that exact snapshot. Above ₹2,000 (strictly) it needs a second one, also in chat.
- "Yes, but make it two" is not a yes. Only a plain yes, right after a prepared order, places it.
- "Under ₹300" in chat means the final bill. If Genie adds something that breaks it, the server undoes it.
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

Results of the final run (22 December 2026, Node 24.23, PostgreSQL 16, Chrome):

| Suite | Result |
| --- | --- |
| Unit and MCP protocol | 129 of 129 |
| PostgreSQL, HTTP, MCP, concurrency | 85 of 85 |
| Browser journeys | 16 of 16 |

### Evaluation

`npm run eval` sends all 40 official intents and 15 multi-turn scenarios through the real HTTP API, MCP server
and database, then judges by reading the database back. The judge has its own diet and allergen rules rather
than the application's, so it cannot share the application's mistakes.

**Live, Sarvam `sarvam-105b`, reasoning effort `low`, three runs:**

| Run | Intents passed | Literal | Scenarios | Constraint violations | Tool calls / message | Reply time p50 / p95 | Tokens in / out | Cost / message |
|---|---|---|---|---|---|---|---|---|
| 1 | 40/40 | 35/40 | 15/15 | 0 | 1.89 | 4.9 s / 7.5 s | 13,840 / 1,323 | ₹0.17 |
| 2 | 40/40 | 36/40 | 15/15 | 0 | 1.88 | 5.3 s / 8.1 s | 13,853 / 1,318 | ₹0.17 |
| 3 | 40/40 | 35/40 | 15/15 | 0 | 1.81 | 5.2 s / 8.9 s | 13,292 / 1,358 | ₹0.17 |

- *Literal* applies the published expectation word for word. Five intents usually cannot be met that way: no open
  restaurant sells biryani in Pune or Delhi (5, 15, 29), or a dessert within ₹150 in Mumbai or Hyderabad (20, 34).
  The *passed* column accepts one alternative there: saying so honestly and offering another way forward.
- A language model varies between runs, so expect small differences. Run it yourself: `npm run eval -- --out=result.json`.
- Cost uses ₹10 / ₹25 per million input / output tokens. Sarvam's own pages disagree on this price, so check your
  invoice and set `LLM_PRICE_INPUT_PER_M` and `LLM_PRICE_OUTPUT_PER_M`. Without them cost is reported as unknown.
- Groq is supported and covered by tests with mocked responses, but was **not** run live here: no key was available.

**Guards, no language model:** 40 of 40 with 0 violations. A scripted "model" tries to add unsafe dishes, exceed limits, place
and cancel orders and lie about it on all 40 intents. This proves the guards, not answer quality.

**An outside assistant over MCP** (`npm run eval:mcp`): a plain assistant that knows nothing about this project gets a token and
15 ordering tasks with diet, allergen, budget and planted-text traps. Three runs: 15, 14 and 15 of 15, with no unsafe or
unapproved order. The missing one was not judged: Sarvam's rate limit stopped it.

Full output: [`docs/evaluation/`](docs/evaluation).

## Deploy

The Docker image builds the app and runs it as a non-root user.

```bash
docker build -t twiggy-genie .
docker run --env-file .env -e HOST=0.0.0.0 -p 3000:3000 twiggy-genie \
  sh -c "node dist/db/migrate.js && node dist/db/seed-cli.js && exec node dist/server/index.js"
```

**Render and Neon, free, good until 31 January:**

1. Create a Neon project. Copy its **direct** connection string (connection pooling off).
2. In Render choose New → Blueprint and pick this repository; `render.yaml` does the rest.
3. Enter `DATABASE_URL`, `SARVAM_API_KEY` and `ALLOWED_ORIGINS` (the service's own `https://` address).
4. Set a spending limit in the Sarvam dashboard: anyone can create evaluation users, and each chat message costs money.

Not Render's own free database: it is deleted after 30 days. A free Render service sleeps after 15 idle minutes and takes about a
minute to wake, which can fail an automated test's first call. A paid instance, or a monitor that opens `/health` every
10 minutes, avoids that. `/health` does not touch the database; `/health/ready` does, so do not poll that one.

Checked locally: the image builds, prepares an empty database, serves the app, takes an MCP order, moves it forward and stops cleanly.
**Not checked: a public deployment.** After deploying, run through the walkthrough below on the live address.

## Settings

Every variable is explained in [`.env.example`](.env.example). The ones that matter most:

| Variable | Default | Meaning |
| --- | --- | --- |
| `DATABASE_URL` | | PostgreSQL connection |
| `LLM_PROVIDER` | `groq` | `sarvam` or `groq`, with the matching key |
| `SARVAM_REASONING_EFFORT` | provider's | `low` is what was evaluated. With `SARVAM_BASE_URL=https://api.sarvam.ai/v1`, `none` cut the median reply from about 6 s to 2 s but missed more tool steps |
| `MCP_PLACE_ORDER_CONSENT` | `client` | See above |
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

## Known limits

- **Delivery times are estimates**: preparation plus distance at 25 km/h. Without a shared location, distance is measured from the city centre, because addresses are free text and there is no geocoder. Responses say which was used.
- **Progress is simulated.** There is no real restaurant, courier or payment, and the interface says so.
- Rate limits and live events live in memory: they reset on restart and need one server.
- Dish photos are illustrative stock photos; dishes without a fair match show a plain tile.
- **Voice** uses Sarvam speech, or the browser's own when there is no Sarvam key. It was tested live with a recorded voice, not with a person at a microphone.
- **Weather** comes from Open-Meteo. Its free quota was used up on the test machine, so only a sample response was tested. When it fails, ideas use the time of day.
- **Group orders** follow the host's diet and allergens. A friend's own allergies are not known, so the friend's page lists the allergens of every dish.
- In `client` mode the server cannot tell whether an outside assistant really asked its user. It can only insist that the assistant says so.
