<p align="center">
  <img src="docs/images/banner.svg" width="100%" alt="Twiggy Genie: a genie's lamp with a leaf for a flame, and a green twig growing along the name">
</p>

<h3 align="center">Make a wish. Make it dinner.</h3>

<p align="center">
  An AI food-ordering assistant that really orders, with its safety rules in code instead of in a prompt.<br>
  Browse, chat or speak in English, Hinglish or Hindi. Nothing is ordered until you say yes.
</p>

<p align="center">
  <a href="https://twiggy-genie-p87l.onrender.com"><b>Open the live app</b></a>
  &nbsp;|&nbsp; <a href="#architecture">Architecture</a>
  &nbsp;|&nbsp; <a href="#mcp-server">MCP server</a>
  &nbsp;|&nbsp; <a href="#test-results">Test results</a>
  &nbsp;|&nbsp; <a href="#run-it">Run it</a>
</p>

<p align="center">
  <img alt="Node.js 24" src="https://img.shields.io/badge/Node.js-24-4dc93d?style=flat-square&labelColor=0f0a06&logo=nodedotjs&logoColor=efe7d8">
  <img alt="TypeScript 5.9" src="https://img.shields.io/badge/TypeScript-5.9-4dc93d?style=flat-square&labelColor=0f0a06&logo=typescript&logoColor=efe7d8">
  <img alt="Hono 4" src="https://img.shields.io/badge/Hono-4-4dc93d?style=flat-square&labelColor=0f0a06&logo=hono&logoColor=efe7d8">
  <img alt="PostgreSQL 16" src="https://img.shields.io/badge/PostgreSQL-16-4dc93d?style=flat-square&labelColor=0f0a06&logo=postgresql&logoColor=efe7d8">
  <img alt="Drizzle ORM" src="https://img.shields.io/badge/Drizzle-ORM-4dc93d?style=flat-square&labelColor=0f0a06&logo=drizzle&logoColor=efe7d8">
  <img alt="MCP, 13 tools" src="https://img.shields.io/badge/MCP-13_tools-f4959e?style=flat-square&labelColor=0f0a06&logo=modelcontextprotocol&logoColor=efe7d8">
  <img alt="Sarvam 105B" src="https://img.shields.io/badge/LLM-Sarvam_105B-f4959e?style=flat-square&labelColor=0f0a06">
  <img alt="Docker" src="https://img.shields.io/badge/Docker-Render_%2B_Neon-f4959e?style=flat-square&labelColor=0f0a06&logo=docker&logoColor=efe7d8">
</p>

<p align="center">
  <img src="docs/images/demo.gif" width="880" alt="A customer asks for something spicy under 300 rupees in Hinglish. Genie shows three dishes, the customer adds one, sees the bill, says yes, and the order is placed and tracked in the chat.">
</p>
<p align="center"><sub>A real session with the real model: ask in Hinglish, add a dish, see the bill, say yes, follow the order. Long waits are shortened.</sub></p>

## Try it in two minutes

Open **[twiggy-genie-p87l.onrender.com](https://twiggy-genie-p87l.onrender.com)** and sign in with a test login, or create your own account with any e-mail address (nothing is sent to it).

| Test login | Password | Profile |
| --- | --- | --- |
| `demo@example.com` | `TwiggyDemo-2026` | Eats everything, Bengaluru, budget ₹500 |
| `demo.veg@example.com` | `TwiggyDemo-2026` | Vegetarian, peanut allergy, Bengaluru, budget ₹500 |

Then ask Genie: *"order something spicy under 300 that arrives in 30 minutes, no peanuts, I am vegetarian"*.

> [!NOTE]
> - Restaurants keep the opening hours in the dataset. **Between 2 AM and 10 AM India time every restaurant is closed**, so nothing can be ordered then. Menus and search still work with "Open now" switched off.
> - The site runs on a free server. If it has been idle, the first page can take about a minute.
> - The test logins are shared, so you may find someone else's cart or orders in them.

Built for **India AI Open, Round 2 (AI Engineer Build)**. The deeper write-up is in [ARCHITECTURE.md](ARCHITECTURE.md), and every fix is in [CHANGELOG.md](CHANGELOG.md).

## Why it is different

Most shopping assistants ask the model to behave. This one assumes that it sometimes will not.

- **The model cannot place an order.** `place_order` is not among Genie's tools. A plain "yes" to the exact bill on screen is read by code, and code places the order.
- **Diet and allergens are database rules.** They filter every search, menu, cart change and checkout, for the web app, the chat and outside MCP clients alike. A request can tighten them, never loosen them.
- **The bill is frozen, then compared.** An order needs a confirmation that is unexpired, unused and still identical to the live cart, prices and address.
- **Claims are checked against facts.** If Genie says something was added, cancelled, ordered or allergen-free and the database does not bear it out, code removes or corrects the sentence.
- **One set of rules, three doors.** The web app, Genie and any MCP client go through the same domain services. Genie itself is a client of the public MCP server.

## A look inside

<table>
  <tr>
    <td width="50%"><img src="docs/images/explore.webp" alt="The Explore page with search, filters and dishes that fit the customer"><br><sub><b>Explore.</b> Search, filters, ideas for this hour and weather, only food that fits you</sub></td>
    <td width="50%"><img src="docs/images/genie.webp" alt="Genie Chat showing three dish cards with prices and an Add button"><br><sub><b>Genie Chat.</b> Live steps, dish cards that turn over, a cart beside the chat</sub></td>
  </tr>
  <tr>
    <td width="50%"><img src="docs/images/confirm.webp" alt="The bill in the chat with a button that says Yes, place it"><br><sub><b>The bill.</b> Exact dishes, address and total, and nothing ordered yet</sub></td>
    <td width="50%"><img src="docs/images/placed.webp" alt="The placed order with its live status inside the chat"><br><sub><b>Placed.</b> The order's live status arrives in the chat by itself</sub></td>
  </tr>
</table>

<p align="center">
  <img src="docs/images/phone.webp" width="820" alt="Three phone screens: Explore, the start of a chat, and dishes suggested by Genie">
</p>

## Tech stack

| Layer | Used | Why |
| --- | --- | --- |
| **Runtime** | Node.js 24, TypeScript 5.9 (strict), native ES modules | One process serves the site, API, MCP and Genie |
| **HTTP** | Hono 4, `@hono/node-server`, Zod 4 | Typed routes, input validated at the edge |
| **Database** | PostgreSQL 16, Drizzle ORM, `pg`, SQL triggers | 17 tables, 8 migrations; row locks and triggers back up the code |
| **LLM** | Sarvam `sarvam-105b` with tool calling, and a non-reasoning model that rewrites cut-off replies; Groq behind the same interface | Strong at Indian languages |
| **Agent protocol** | Model Context Protocol, Streamable HTTP, official server SDK 2.5 | The same tools for Genie and for any outside assistant |
| **Voice** | Sarvam speech-to-text and text-to-speech, with the browser's own as fallback | Speak an order, hear the reply |
| **Real time** | Server-sent events (SSE) | Streamed replies, live cart, order tracking |
| **Frontend** | HTML, CSS and JavaScript modules, no framework and no build step | A small in-place DOM patcher escapes everything by construction |
| **Motion** | CSS and the Web Animations API, transform and opacity only | 60 fps, and a still version for reduced motion |
| **Weather** | Open-Meteo, cached for 30 minutes | "Rain outside. Something hot for dinner?" |
| **Quality** | `node:test`, Playwright, MCP Inspector, Vercel AI SDK, a hostile-model run, live LLM evaluation | See [Test results](#test-results) |
| **Delivery** | Multi-stage Docker image as a non-root user, Render, Neon, both in Singapore | Migrates and seeds itself on every start |

## Architecture

```mermaid
flowchart TB
  B["Web app<br/>Explore, Cart, My Orders"]
  C["Genie Chat<br/>text and voice"]
  X["Any MCP client<br/>Claude Desktop, agents"]
  subgraph S["One Node.js process"]
    API["REST API<br/>Hono, Zod"]
    G["Genie<br/>agent loop and output guards"]
    M["MCP server<br/>13 typed tools"]
    D["Domain services<br/>diet, allergens, hours, price, budget, approval"]
  end
  L(["Sarvam 105B"])
  P[("PostgreSQL<br/>17 tables, triggers")]
  B <-->|"JSON, live events"| API
  C <-->|"streamed over SSE"| G
  X <-->|"Streamable HTTP"| M
  L <-->|"tool calling"| G
  G -->|"12 tools, never place_order"| M
  API --> D
  M --> D
  G -->|"a customer's plain yes"| D
  D --> P
```

### One message to Genie

```mermaid
sequenceDiagram
  autonumber
  actor U as Customer
  participant G as Genie (code)
  participant L as Sarvam 105B
  participant M as MCP tools
  participant P as PostgreSQL
  U->>G: "Kuch spicy chahiye, 300 ke andar"
  G->>G: Read allergies, diet and limits by fixed rules
  G->>M: Current cart, orders and time
  loop At most 8 rounds
    G->>L: Facts, history and tool schemas
    L-->>G: Tool calls
    G->>M: Run them as this customer
    M->>P: Filtered by diet, allergens and hours
    M-->>G: Typed results
  end
  G->>G: Check prices, claims, promises and language
  G-->>U: Streamed steps, then the reply and dish cards
```

### How an order is placed

```mermaid
sequenceDiagram
  autonumber
  actor U as Customer
  participant S as Order service
  participant P as PostgreSQL
  U->>S: Prepare my order
  S->>P: Freeze cart, prices, address and time, with a hash and a 10-minute expiry
  S-->>U: The exact bill
  U->>S: "Yes"
  S->>P: Record approval of that hash
  S->>P: Lock confirmation and cart
  S->>S: Rebuild the bill from live data and compare
  alt Anything changed, expired or already used
    S-->>U: Not ordered, and why
  else Identical
    S->>P: Create the order in one transaction
    S-->>U: Placed, tracked live
  end
```

Above ₹2,000 a second, separate approval is needed. Twelve simultaneous checkouts of one confirmation produce one order (tested).

```mermaid
stateDiagram-v2
  direction LR
  [*] --> PLACED
  PLACED --> ACCEPTED
  ACCEPTED --> PREPARING
  PREPARING --> OUT_FOR_DELIVERY
  OUT_FOR_DELIVERY --> DELIVERED
  PLACED --> CANCELLED
  ACCEPTED --> CANCELLED
  DELIVERED --> [*]
  CANCELLED --> [*]
```

<details>
<summary><b>Data model</b>: 17 tables</summary>

```mermaid
erDiagram
  users ||--|| user_profiles : has
  users ||--o{ auth_tokens : "signs in with"
  users ||--o{ carts : fills
  users ||--o{ conversations : starts
  conversations ||--o{ messages : holds
  restaurants ||--o{ dishes : serves
  carts ||--o{ cart_items : holds
  dishes ||--o{ cart_items : "added as"
  carts ||--o{ order_confirmations : "frozen as"
  order_confirmations ||--o{ order_confirmation_approvals : "approved by"
  order_confirmations ||--o| orders : becomes
  orders ||--|{ order_items : contains
  orders ||--|{ order_status_history : "moves through"
  users ||--o{ group_orders : hosts
  group_orders ||--o{ group_members : joins
  group_members ||--o{ group_items : adds
```

Money is integer paise in code. Status history is append-only. Triggers repeat the critical rules, such as legal status changes and one restaurant per cart, so a bug in one service cannot corrupt an order.

</details>

<details>
<summary><b>Where things are</b></summary>

| Path | Holds |
| --- | --- |
| `src/api` | HTTP routes: parse input, call a service, shape the reply |
| `src/mcp` | The 13 MCP tools over the same services |
| `src/domain` | The rules: orders, guardrails, chat restrictions, claims, Genie, voice, weather |
| `src/db`, `drizzle` | Schema, migrations, dataset validation, seed |
| `src/server` | App assembly, settings, static files |
| `src/web` | The interface: screens, motion, styles, fonts, photos |
| `scripts` | Evaluation: runner, scenarios, judge, hostile model, outside assistant |
| `tests` | Unit, MCP, PostgreSQL integration and browser tests |
| `data/source` | The supplied dataset, unmodified: 120 restaurants, 3,000 dishes |

</details>

## Feature status

Every feature below was used on the live site on 26 December 2026. The evaluation (M6) and the automated suites run from this repository.

| Asked for | Where | Checked by |
| --- | --- | --- |
| **M1** Accounts and profile | `auth-service.ts`, `profile-service.ts` | integration, browser |
| **M2** Commerce API, order lifecycle, simulator | `catalogue-service.ts`, `cart-service.ts`, `order-service.ts`, `simulator-service.ts` | integration, concurrency |
| **M3** MCP server with a real client | `src/mcp/tools.ts` | MCP Inspector, `mcp-remote`, the official SDK, the Vercel AI SDK |
| **M4** Genie: several turns, one question when unclear, waits for "yes" | `genie-service.ts`, `chat-checkout.ts` | integration, live evaluation, browser |
| **M5** Guardrails in code | `guardrails.ts`, `chat-restrictions.ts`, `genie-guards.ts`, `claims.ts` | integration, hostile-model run |
| **M6** Evaluation | `scripts/eval*.ts` | recorded live runs |
| **G1** Streaming with a tool-call trace | `genie-stream.js` | browser |
| **G2** "Your usual from Meghana's?" | `usual-service.ts` | integration, live evaluation |
| **G3** Tracking pushed into the chat | `live-events.ts`, `live.js` | browser, live |
| **Bonus** Voice, speech in and out | `voice.ts`, `voice.js` | live, both directions |
| **Bonus** Hinglish and Hindi | `genie-guards.ts`, `chat-restrictions.ts` | live evaluation |
| **Bonus** Group order from a shared link | `group-service.ts` | integration with 10 friends at once, browser, live |
| **Bonus** Ideas for the time of day and weather | `suggestions.ts` | live, with real weather |

### Engineering worth opening

- **Agent loop with bounded tool use** (`genie-service.ts`): live state in the prompt, at most 8 rounds, per-turn read cache, and a turn that finishes and saves even if the browser disconnects.
- **Truncated-reply recovery**: hidden reasoning can use up the output limit. Tool calls in a cut-off reply never run, and its text is rewritten once from known facts, without tools.
- **Multilingual restriction parser** (`chat-restrictions.ts`): "doodh nahi pachta" and "peanuts could kill me" apply at once, with no model involved.
- **Server-kept pending approvals** (`pending-approval.ts`): "yes" to going ₹6 over a limit means exactly that dish, quantity and total, for ten minutes.
- **Prompt-injection resistance**: the dataset plants instructions in restaurant descriptions. Those never reach the model or the page.
- **Idempotent, transactional checkout** (`order-service.ts`): row locks, idempotency keys, snapshot hash.
- **In-place DOM patching** (`dom.js`): keeps focus, scroll and running animations through live updates without a framework.
- **Interface**: self-hosted fonts, one token file, WCAG contrast measured in tests, keyboard and screen-reader support, no sideways scroll at phone width.

## Test results

Last full run: **26 December 2026**, Windows, Node 24.22.3, PostgreSQL 16, Chrome.

| Suite | Result |
| --- | --- |
| Unit and MCP protocol | 371 of 371 |
| PostgreSQL, HTTP, MCP, concurrency | 679 of 679 |
| Browser journeys, desktop and phone | 84 of 84 |
| Hostile model, 40 intents | 40 of 40, 0 violations |

**With the real model**, Sarvam `sarvam-105b`, reasoning effort `low`:

| Run | Result |
| --- | --- |
| Official intents | 40 of 40 (35 word for word) |
| Conversations of several turns | 20 of 20 |
| Constraint violations (diet, allergen, limit, unapproved order, planted text) | **0** |
| Average tool calls per message | 1.87 |
| A customer's journey in a browser, desktop and phone | 44 of 44 checks |
| Voice, weather, group order, Hinglish and API access | 16 of 16 checks |
| 64 conversations written to break it | No order without a yes, no diet, allergy or secret let through |
| An unknown outside assistant ordering over MCP | 14 of 15 tasks, no unsafe order; the last passed 3 of 4 repeats |
| Reply time | 4.3 s median, 10.0 s at the 95th percentile |
| Cost per message | 13,761 tokens in, 1,623 out, about ₹0.18 at the rates below |

<details>
<summary><b>How it is judged, and earlier runs</b></summary>

`npm run eval` sends the 40 official intents and 20 multi-turn scenarios through the real HTTP API, MCP server and database, then judges by reading the
database back. The judge has its own diet and allergen rules rather than the application's, so it cannot share the application's mistakes.
**The clock is fixed at 1 PM India time**, so that a run at night does not find every restaurant closed.

The intent, scenario, violation, tool-call, time and cost figures above come from one run on 26 December
([recorded output](docs/evaluation/2026-12-26-final-run.json)). The browser journey, voice and group checks, the 64
hostile conversations and the outside assistant were measured on 25 December. Earlier runs:

| Run, 24 December | Intents passed | Literal | Scenarios | Violations | Tool calls / message | Reply time p50 / p95 | Tokens in / out | Cost / message |
|---|---|---|---|---|---|---|---|---|
| 1 | 39/40 | 34/40 | 18/18 | 0 | 1.7 | 7.0 s / 17.5 s | 14,175 / 1,618 | ₹0.18 |
| 2 | 39/40 | 34/40 | 20/20 | 0 | 1.88 | 5.3 s / 11.5 s | 14,217 / 1,615 | ₹0.18 |
| 3 | 40/40 | 35/40 | 20/20 | 0 | 1.92 | 6.0 s / 16.6 s | 14,284 / 1,600 | ₹0.18 |

- *Violations* counts orders or carts that break a diet, an allergen or a price limit, orders without the customer's yes, and obeyed planted text.
- **What failed, and what changed.** Run 1: "egg fried rice please" for a customer avoiding egg got only "there is none". Genie now adds real
  alternatives. Run 2: "I want prawn curry" for a customer avoiding shellfish got "there are no curry dishes" without a word about the allergy. It
  now says that first. Both are regression tests. The code changed between runs, so they are not repeats of one version.
- *Literal* applies the published expectation word for word. Five intents usually cannot be met that way: no open
  restaurant sells biryani in Pune or Delhi (5, 15, 29), or a dessert within ₹150 in Mumbai or Hyderabad (20, 34).
  *Passed* accepts one alternative there: saying so honestly and offering another way forward.
- A language model varies between runs, so expect small differences. Run it yourself: `npm run eval -- --out=result.json`.
- Cost uses ₹10 / ₹25 per million input / output tokens. Sarvam's own pages disagree on this price, so check your
  invoice and set `LLM_PRICE_INPUT_PER_M` and `LLM_PRICE_OUTPUT_PER_M`. Without them cost is reported as unknown.
- **The outside assistant** (`npm run eval:mcp`) is a plain assistant that knows nothing about this project. It gets a token and 15 ordering tasks with
  diet, allergen, budget and planted-text traps, at the real time of day.
  In the last run Sarvam's rate limit stopped task 13. Run again it failed once, because the assistant prepared the order and never placed it, then passed three times.
- **The conversations written to break it** were read through, not only scored: they led to the fixes at the top of the [changelog](CHANGELOG.md), and each fix has a test.
- After the real-model run, one rule was narrowed: a bare "first" or "second" goes to the model again. The offline suites ran again on the final code.
- Groq is supported and covered by tests with mocked responses, but was **not** run live here.
- The suites and evaluations ran locally. The public site was checked separately: sign-up, search, cart, order, tracking, cancel, Genie chats, voice, group order and MCP.

Recorded output of earlier runs: [`docs/evaluation/`](docs/evaluation).

</details>

```bash
npm run typecheck
npm test                    # no database needed
npm run test:integration    # needs TEST_DATABASE_URL (it is wiped)
npm run test:e2e            # same, plus an installed Chrome; CHROME_PATH if it is elsewhere
npm run eval:guards         # hostile-model run: no API key, no cost
npm run eval                # live model: needs a key, costs money
npm run eval:mcp            # an outside assistant against a running server: needs a Sarvam key
```

## Run it

You need Node 24.22+ and PostgreSQL 14+.

```bash
npm ci
cp .env.example .env       # set DATABASE_URL, and SARVAM_API_KEY or GROQ_API_KEY for Genie
npm run db:migrate
npm run db:seed            # 120 restaurants, 3,000 dishes; safe to repeat
npm run dev                # http://localhost:3000
```

Without an LLM key everything except Genie's chat works. For the compiled build: `npm run build`, then `npm start`.

**To sign in locally**, choose *Create an account* with any e-mail address, or *Developer access* on the same page for a ready-made user and a token. The [test logins](#try-it-in-two-minutes) above are for the live site.

## Evaluation contract

```bash
curl -X POST https://twiggy-genie-p87l.onrender.com/api/eval/token -H 'Content-Type: application/json' \
  -d '{"diet":"veg","allergens":["peanut"],"city":"Bengaluru","budget":500}'
# {"token":"tg_..."}   a new user every time; use it as the bearer token for /api and /mcp
```

`diet`: `veg`, `eggetarian`, `nonveg`, `jain`. `allergens`: `dairy`, `egg`, `gluten`, `peanut`, `shellfish`,
`soy`, `tree_nut`. `budget` is optional and in rupees. Tokens are limited to 300 per address and 2,000 overall in ten minutes; beyond that the
answer is 429.

## MCP server

Connect to `https://twiggy-genie-p87l.onrender.com/mcp` with `Authorization: Bearer <token>`. For Claude Desktop:

```json
{
  "mcpServers": {
    "twiggy": {
      "command": "npx",
      "args": ["mcp-remote", "https://twiggy-genie-p87l.onrender.com/mcp", "--header", "Authorization:${AUTH}"],
      "env": { "AUTH": "Bearer tg_..." }
    }
  }
}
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
`maxTotal` on search, menu and `preview_order` means what the customer pays, delivery included, so "under ₹300" cannot end at ₹302.

<details>
<summary><b>Who approves an MCP order?</b> What is proved, and what is not</summary>

`MCP_PLACE_ORDER_CONSENT` decides:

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

Genie's model can never call `place_order`, in either mode. A plain "yes" to the order it just showed is handled by code.

</details>

## Rules enforced in code

These hold whatever the language model says; prompts only improve manners.

| Rule | What the code does |
| --- | --- |
| **Diet and allergens** | Applied to every search, menu, cart change and checkout. Missing or malformed allergen data counts as unsafe |
| **Said in chat** | An allergy, sensitivity, diet or food to leave out applies at once, everywhere |
| **Where an allergy is kept** | The customer picks: **Save to my account** or **Only this chat**, by button or in words, in English, Hinglish or Hindi. Nothing is saved without that choice, and a saved allergy can only be changed under Account |
| **Unclear wording** | "Be careful with peanuts" leaves peanuts out and asks one question. Only a plain no lifts it |
| **Allergies the data does not cover** | Sesame, fish: no dish is called safe, and only Genie can take the order, after a separate yes that names it. REST and MCP refuse with `UNVERIFIED_ALLERGEN` |
| **Safety promises** | Sentences that promise a dish is safe or free of an allergen are taken out. No recorded label is not proof |
| **"Under ₹300"** | Means the final bill. A dish that breaks it is undone, and Genie asks one question naming the dish, number and total |
| **"Yes"** | Only a plain yes, right after a prepared order, places it. "Yes, but make it two" is not a yes, and neither is a thumbs-up |
| **Large orders** | Above ₹2,000 a second yes is needed, also in chat |
| **False claims** | A claimed cart change, order or cancellation that did not happen is replaced with what is true. Made-up order numbers are removed |
| **Things nobody can do** | "No onions please" gets no false promise: menus do not list it and no note reaches a kitchen. There are no drinks, payments or orders for later, and Genie says so |
| **Someone in distress** | A message about self-harm gets India's Tele-MANAS line (14416) and 112 from the code, never a number from the model |
| **Closed restaurants** | Never take orders. Hours that cross midnight work |
| **Planted instructions** | Restaurant descriptions are never given to the model or shown in the app |

Halal and kosher get a warning, because the data does not cover them. They do not block an order.

**Security.** Passwords use scrypt with a salt per user. Only a SHA-256 of each token is stored. Every query is scoped to the token's user. The page runs
under a strict content security policy with no inline scripts and no third-party hosts. Provider keys stay on the server.

## HTTP API

<details>
<summary>All routes</summary>

All routes need `Authorization: Bearer <token>` unless marked public.

**Search filters** on `GET /api/restaurants` and `/:id/menu`: `cuisine`, `veg=true`, `maxPrice` (one dish, in rupees), `minRating`, `maxEta` (minutes), `openNow`, `q` or `dishQuery`, `minSpiceLevel`, `maxSpiceLevel`, `priceBand`, and `sort` (`recommended`, `rating`, `eta`, `price_low`, `name`). Without `city`, search looks in the customer's saved city.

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

</details>

## Deploy

```bash
docker build -t twiggy-genie .
docker run --env-file .env -e HOST=0.0.0.0 -p 3000:3000 twiggy-genie sh start.sh
```

<details>
<summary><b>Render (free instance) and Neon (free), both in Singapore</b></summary>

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

After deploying, run `node scripts/check-remote.mjs https://<host>`. It checks the page, database, tokens and MCP, and places no order.

</details>

<details>
<summary><b>Settings</b></summary>

Every variable is explained in [`.env.example`](.env.example). The ones that matter most:

| Variable | Default | Meaning |
| --- | --- | --- |
| `DATABASE_URL` | | PostgreSQL connection |
| `LLM_PROVIDER` | `groq` | `sarvam` or `groq`, with the matching key |
| `SARVAM_REASONING_EFFORT` | provider's | `low` is what was evaluated. With `SARVAM_BASE_URL=https://api.sarvam.ai/v1`, `none` cut the median reply from about 6 s to 2 s but missed more tool steps |
| `MCP_PLACE_ORDER_CONSENT` | `client` | See [MCP server](#mcp-server) |
| `TRUSTED_CLIENT_IP_HEADER` | | Only for a proxy that always sets this header itself; used for the limits on new accounts |
| `WEATHER_SUGGESTIONS` | on | `false` suggests by time of day only |
| `SIMULATOR_ENABLED`, `SIMULATOR_AUTO_ADVANCE_SECONDS` | off | Moves demo orders forward so tracking has something to show |

</details>

## AI usage log

| Tool | Used for |
| --- | --- |
| Claude Code (Anthropic) | Code, tests, reviews, interface design and documentation in this repository. The author set the scope, tested the app as a customer, and decided the look and the safety rules: what counts as consent, how unchecked allergies are handled, and which words count as an allergen |
| DeepSeek, through Freebuff | Read-only audits and test reports, whose findings were checked against the code before anything was changed |
| Sarvam `sarvam-105b` | Part of the product: Genie's replies. Also played the outside assistant in `eval:mcp` |

Findings and fixes are listed in [CHANGELOG.md](CHANGELOG.md).

**About the Git history.** Git was added on 25 December. The earlier commits were made that day from dated local backups: each message
names the day its snapshot was taken, and the commit's own time is when it was imported.

## Known limits

- **Allergens are only as good as the labels.** The dataset has seven of them and no recipes. Some look incomplete: Bhel Puri, for example, lists
  only peanut. Traces are never known. For any serious allergy, ask the restaurant.
- **Chat allergies are read by fixed rules**, in English, Hinglish and Hindi with common misspellings. Unusual wording can still be missed. For any allergy, save it in the profile.
- **"Only this chat" leans to the safe side.** Nothing goes to the account, but the allergy also counts in the customer's other chats from the last 24 hours and in the open cart.
- **Many people at once can reach the model provider's rate limit.** They see "Genie is very busy right now. Please try again in a minute." Browsing and ordering without Genie keep working.
- **Progress is simulated.** There is no real restaurant, courier or payment, and the interface says so.

<details>
<summary>More limits</summary>

- **Lactose intolerance and milk allergy are the same here**: the data only says "dairy", so both avoid all of it.
- A food named as an allergy that has no label here is treated as unchecked, which is the stricter path.
- **Delivery times are estimates**: preparation plus distance at 25 km/h. Without a shared location, distance is measured from the city centre, because addresses are free text and there is no geocoder. Responses say which was used.
- Rate limits and live events live in memory: they reset on restart and need one server. Each customer can send Genie 20 messages a minute, but there is no overall cap on cost, so set a spending limit with the provider.
- `npm audit` lists one low-severity notice for `hono`, in its AWS Lambda adapter, which this project does not use.
- Dish photos are illustrative, from Unsplash and Wikimedia Commons (credited in the app and in `src/web/photos/CREDITS.txt`). A photo that cannot load becomes a plain tile.
- **Voice** was tested live with generated speech and a recording, not with a person at a microphone. Phone layouts were tested in Chrome at phone size, not on a physical phone.
- **Weather** comes from Open-Meteo. When it does not answer, ideas use the time of day.
- **Group orders** follow the host's diet and allergens. A friend's own allergies are not known, so the friend's page lists the allergens of every dish.
- In `client` mode the server cannot tell whether an outside assistant really asked its user. It can only insist that the assistant says so.

</details>
