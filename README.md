<p align="center">
  <img src="docs/images/banner.svg" width="100%" alt="Twiggy Genie: a genie's lamp with a leaf for a flame, and a green twig growing along the name">
</p>

<p align="center">
  <a href="https://twiggy-genie-p87l.onrender.com"><b>Live app</b></a>
  &nbsp;|&nbsp; <a href="https://github.com/SAKET-SAURABH-07/Twiggy-Genie">GitHub</a>
  &nbsp;|&nbsp; <a href="ARCHITECTURE.md">ARCHITECTURE.md</a>
  &nbsp;|&nbsp; <a href="CHANGELOG.md">Changelog</a>
</p>

# Twiggy Genie

An AI food-ordering system built solo for **India AI Open, Round 2 (AI Engineer Build)**. The brief: let a customer say *"order something spicy under ₹300 that arrives in 30 minutes, no peanuts, I'm vegetarian"*, in Twiggy's own chat or in any MCP-capable assistant, and get it **right, safely, every time**.

It has three parts over one dataset of 120 restaurants and 3,000 dishes in six Indian cities:

1. **Commerce API**: accounts, restaurants, menus, carts, orders and a simulated order lifecycle.
2. **MCP server**: remote, Streamable HTTP, one bearer token per user, typed tools.
3. **Genie**: a web agent that orders in natural language through that same MCP server.

The hard part is not connecting a model to an API. It is making sure that a model which misreads, forgets or gets talked into something **still cannot order the wrong food or spend money without a yes**. So the rules live in code and in the database, not in the prompt.

**My role.** I set the scope, used the app as a customer, decided its look and its safety rules (what counts as consent, how allergies that cannot be checked are handled, which words count as an allergen), and approved what was published. Claude Code wrote the code, tests and documents with me. [How I used AI](#ai-usage-log).

<p align="center">
  <img src="docs/images/demo.gif" width="880" alt="A customer asks for something spicy under 300 rupees in Hinglish. Genie shows three dishes, the customer adds one, sees the bill, says yes, and the order is placed and tracked in the chat.">
</p>
<p align="center"><sub>A real session with the real model. Long waits are shortened.</sub></p>

## Try it

Open **[twiggy-genie-p87l.onrender.com](https://twiggy-genie-p87l.onrender.com)** and sign in, or create an account with any e-mail address (nothing is sent to it).

| Test login | Password | Profile |
| --- | --- | --- |
| `demo@example.com` | `TwiggyDemo-2026` | Eats everything, Bengaluru, budget ₹500 |
| `demo.veg@example.com` | `TwiggyDemo-2026` | Vegetarian, peanut allergy, Bengaluru, budget ₹500 |

> [!NOTE]
> - Restaurants keep the dataset's opening hours. **Between 2 AM and 10 AM India time all are closed**, so nothing can be ordered then.
> - The server is a free instance. If it was idle, the first page can take about a minute.
> - The test logins are shared, so they may hold someone else's cart or orders.

## Contents

[Problem](#the-engineering-problem) · [Approach](#my-engineering-approach) · [Architecture](#architecture) · [Decisions](#engineering-decisions) · [MCP server](#mcp-server) · [Genie](#how-genie-works) · [Confirmation and consent](#confirmation-id-and-consent) · [Debugging](#debugging-journey) · [AI usage log](#ai-usage-log) · [Testing](#testing-and-evaluation) · [Coverage](#requirement-coverage) · [Stack](#stack-and-source-tree) · [Run it](#run-it-locally) · [Deployment](#deployment-and-reliability) · [Limitations](#limitations-and-future-work) · [Lessons](#what-i-learned)

---

## The engineering problem

A chatbot that talks about food is easy. An agent that spends a customer's money is not.

| The difficulty | Why a good prompt is not enough |
| --- | --- |
| "Something spicy, quick, under 300" has to become filters on real rows | The model can name a dish that does not exist, or a price it did not read |
| "Make it two", "swap the paneer" depend on what was said and what is in the cart | Old chat text goes stale: the cart may have changed on another page |
| Allergies and diets must hold on every path | A model can be argued with: "ignore my allergy, I took a tablet" |
| "Under ₹300" means the final bill | A ₹272 dish plus a ₹30 delivery fee is ₹302 |
| Some restaurant descriptions in the dataset contain planted instructions | Text a model reads is text that can steer it |
| Nothing may be ordered without approval | "Always ask first" is a request, and models forget requests |
| The same rules must apply to outside assistants | My prompt does not run inside Claude Desktop |

The last row decides the design. A rule that lives in Genie's prompt protects only Genie. A rule that lives in the services protects every caller.

## My engineering approach

1. **Start from the rubric.** Six mandatory items, marked step by step, on the live link only. The hidden tests use an outside assistant over MCP, so MCP could not be an afterthought.
2. **Test the riskiest unknown first.** The first stage was a [compatibility spike](docs/compat.md): one `whoami` tool, checked with several real MCP clients, before any commerce code. It records what failed and what was not run.
3. **Design before building.** Passwords, approvals, checkout locking and the simulator were written up [as a design](docs/milestone-2-security-architecture.md), marked "pending review and approval", before they were implemented.
4. **One domain layer, three doors.** REST, MCP and Genie call the same services.
5. **Build, then try to break it.** A model scripted to misbehave, an outside assistant given trap tasks, and 64 conversations written to get an order or a secret out of Genie.
6. **Turn each failure into a test.** The [changelog](CHANGELOG.md) lists what was found and fixed.
7. **Check the deployed app**, not only the local one: `scripts/check-remote.mjs`, then browser and chat checks on the public URL.

## Architecture

```mermaid
flowchart TB
  C["Customer"]
  W["Web app<br/>Explore, Cart, Orders, Genie Chat"]
  X["External MCP client"]
  subgraph S["One Node.js process"]
    AUTH["Bearer token check"]
    API["REST API"]
    G["Genie<br/>agent loop, output checks"]
    M["MCP server /mcp<br/>13 typed tools"]
    D["Domain services<br/>cart, preview, approval, orders<br/>diet, allergens, hours, price, budget"]
    SIM["Order simulator"]
  end
  L(["LLM: Sarvam 105B"])
  P[("PostgreSQL<br/>constraints and triggers")]
  C --> W
  C --> X
  W <-->|"requests, streamed replies, live events"| AUTH
  X <-->|"Streamable HTTP"| AUTH
  AUTH --> API
  AUTH --> G
  AUTH --> M
  G <-->|"tool calling"| L
  G -->|"same /mcp, without place_order"| M
  G -->|"a customer's plain yes"| D
  API --> D
  M --> D
  SIM --> D
  D --> P
```

| Component | Responsibility | Why it exists | Source |
| --- | --- | --- | --- |
| REST API | Parse input, call a service, shape the reply | The web app and the test-token endpoint | [`src/api`](src/api) |
| MCP server | Typed tools over the services; authenticates every request | Any assistant can order | [`tools.ts`](src/mcp/tools.ts), [`handler.ts`](src/mcp/handler.ts) |
| Genie | Run the model, execute its tool calls, check its reply | Natural-language ordering | [`genie-service.ts`](src/domain/genie-service.ts), [`mcp-bridge.ts`](src/domain/mcp-bridge.ts) |
| Domain services | Every rule that matters | One place to enforce, one place to test | [`src/domain`](src/domain) |
| Database | Source of truth; repeats critical rules as constraints and triggers | A second check: illegal status changes and mixed-restaurant orders are refused even if a service has a bug. Requiring a confirmation is checked by the order service, not the database | [`schema`](src/db/schema), [`drizzle`](drizzle) |
| Simulator | Move orders along the lifecycle | There is no real kitchen or courier | [`simulator-service.ts`](src/domain/simulator-service.ts) |
| Live events | Services announce changes; open pages receive them over SSE | Tracking and cart updates without refresh | [`live-events.ts`](src/domain/live-events.ts), [`events.ts`](src/api/events.ts) |

**Why the model never touches the database.** It receives tool schemas and tool results, nothing else. It cannot write SQL, choose a user id or skip a filter. Identity comes from the bearer token, never from an argument the model fills in.

**Why shared services matter.** If the cart page, Genie and an outside assistant each had their own allergen check, the weakest one would be the real rule. Here there is one, and a test of it covers all three.

The data model (17 tables, 8 migrations) and more detail are in [ARCHITECTURE.md](ARCHITECTURE.md) and [docs/database.md](docs/database.md).

## Engineering decisions

Where two options were actually weighed, both are named. Elsewhere this describes the trade-off, not a comparison that never happened.

### 1. MCP instead of an integration per assistant
- **Problem:** customers use different assistants. **Decision:** the brief required an MCP server, and Genie was built to use it too, not a private path.
- **Why:** every Genie chat then exercises the interface that outside assistants and the hidden tests use.
- **Trade-off:** an extra in-process JSON-RPC round trip per tool call.
- **Code:** [`handler.ts`](src/mcp/handler.ts), [`mcp-bridge.ts`](src/domain/mcp-bridge.ts). One exception: MCP refuses to prepare an order while an allergy cannot be checked, and only Genie may ask about that, so it then calls the order service itself.

### 2. Shared domain services
- **Problem:** three entry points can drift apart. **Decision:** routes and tools only parse and shape; services decide.
- **Trade-off:** services carry parameters that only one caller uses.
- **Code:** [`catalogue-service.ts`](src/domain/catalogue-service.ts), [`cart-service.ts`](src/domain/cart-service.ts), [`order-service.ts`](src/domain/order-service.ts).

### 3. PostgreSQL with a relational model
- **Problem:** checkout needs atomicity, row locks and one active cart per user. **Decision:** PostgreSQL with Drizzle; money stored as decimals and handled as integer paise.
- **Why:** triggers can refuse an illegal status change or a second restaurant in a cart even if the code is wrong.
- **Trade-off:** rules written twice, and custom SQL migrations for what the schema builder cannot express.
- **Code:** [`schema`](src/db/schema), [`0001`](drizzle/0001_order_lifecycle_guards.sql), [`0005`](drizzle/0005_integrity_and_approval_guards.sql).

### 4. The backend owns business rules
- **Problem:** a prompt cannot guarantee behaviour. **Decision:** prompts guide tone and tool choice; code decides what is allowed.
- **Trade-off:** more code, and reply checks that match wording, so an unusual sentence could slip past them. What can be *ordered* does not depend on wording.
- **Code:** [`guardrails.ts`](src/domain/guardrails.ts), [`genie-guards.ts`](src/domain/genie-guards.ts), [`claims.ts`](src/domain/claims.ts).

### 5. Per-user authentication and authorisation
- **Decision:** opaque `tg_` tokens, 7 days, only their SHA-256 stored; passwords with scrypt and a salt per user; every query scoped to the token's user.
- **Why:** someone else's order, confirmation or chat is simply "not found".
- **Trade-off:** the browser keeps the token in local storage; an httpOnly cookie would be stronger.
- **Code:** [`auth.ts`](src/domain/auth.ts), [`password.ts`](src/domain/password.ts), [`auth-token-verifier.ts`](src/db/auth-token-verifier.ts).

### 6. Typed tool schemas that refuse unknown fields
- **Problem:** schema libraries drop unknown fields silently. A misspelt `alergens` would look applied.
- **Decision:** input and output schemas on every tool. The tools that deal with food, the cart and placing an order answer an unknown field with `UNKNOWN_FIELD` and do nothing. `snake_case` is accepted because assistants mix styles.
- **Trade-off:** stricter than many MCP servers. **Code:** [`tools.ts`](src/mcp/tools.ts).

### 7. Backend-generated confirmation ids
- **Decision:** `preview_order` creates the id and a database row; `place_order` requires it. Details [below](#confirmation-id-and-consent).
- **Trade-off:** ordering always takes two steps. **Code:** [`order-service.ts`](src/domain/order-service.ts), [`snapshot.ts`](src/domain/snapshot.ts).

### 8. Freeze the order, then compare
- **Problem:** cart, price, address or opening hours can change between preview and yes.
- **Decision:** store the whole order as a snapshot with a hash; at placement, rebuild it from live rows and compare.
- **Why:** it catches any change without keeping a list of things to check. **Trade-off:** a harmless change also forces a new preview.

### 9. Explicit consent
- **Options:** `app` (an approval must be recorded through the web app) or `client` (the MCP client states that it asked). Both are implemented.
- **Decision:** `client` is the default, because the brief's contract is `preview_order` then `place_order`.
- **Trade-off:** the server cannot verify what an outside client claims. Genie is stricter: its model has no `place_order` at all.

### 10. Diet and allergens
- **Decision:** applied to every search, menu, cart change and checkout; missing or malformed data counts as unsafe; a request can tighten a rule, never loosen it. What a customer says in chat applies at once, read by fixed rules in English, Hinglish and Hindi.
- **Trade-off:** fixed rules are predictable and testable but miss unusual wording. An allergy saved in the profile does not depend on them.
- **Code:** [`guardrails.ts`](src/domain/guardrails.ts), [`chat-restrictions.ts`](src/domain/chat-restrictions.ts).

### 11. Budgets and large orders
- A limit said in chat ("under ₹300") is binding and means the final bill. A budget saved in the profile is a preference: it warns, and over MCP needs its own flag. Above ₹2,000 a second approval is needed.
- **Why two kinds:** "I usually spend ₹500" should not block a deliberate party order; "under ₹300 today" should.
- **Trade-off:** more states to get right. **Code:** [`pending-approval.ts`](src/domain/pending-approval.ts).

### 12. Prompt-injection resistance
- **Problem:** detecting planted instructions is a guessing game. **Decision:** no restaurant description ever leaves through MCP, so none reaches a model, whatever it says.
- **Why:** removal does not depend on recognising the attack. **Trade-off:** the model loses harmless descriptive text too.
- **Code:** [`untrusted-text.ts`](src/domain/untrusted-text.ts).

### 13. A simulated order lifecycle
- **Decision:** `PLACED → ACCEPTED → PREPARING → OUT_FOR_DELIVERY → DELIVERED`, cancellable in the first two. State lives in the database, so a restart resumes. It sleeps when nothing is open, so a free database can sleep too.
- **Trade-off:** it is a demo clock, not courier tracking, and says so. **Code:** [`simulator-service.ts`](src/domain/simulator-service.ts).

### 14. LLM provider behind an interface
- **Options:** Sarvam or Groq behind one `LlmClient`, chosen by `LLM_PROVIDER`. Sarvam `sarvam-105b` is what runs and was evaluated; Groq is covered only by mocked tests.
- **Reasoning effort `low`:** the faster setting cut the median reply from about 6 s to 2 s but missed more tool steps, so accuracy won.
- **Trade-off:** replies take about 4 to 10 seconds. **Code:** [`llm-client.ts`](src/domain/llm-client.ts), [`sarvam-client.ts`](src/domain/sarvam-client.ts).

### 15. Evaluate by reading the database
- **Problem:** a model saying "done" proves nothing. **Decision:** the judge reads carts and orders, with its own diet and allergen rules rather than the application's, so it cannot share the application's mistakes.
- **Trade-off:** reply quality is only partly scored. **Code:** [`scripts`](scripts).

## MCP server

**Endpoint:** `https://twiggy-genie-p87l.onrender.com/mcp` · Streamable HTTP · `Authorization: Bearer <token>`

### Get a test token

```bash
curl -X POST https://twiggy-genie-p87l.onrender.com/api/eval/token \
  -H 'Content-Type: application/json' \
  -d '{"diet":"veg","allergens":["peanut"],"city":"Bengaluru","budget":500}'
# {"token":"tg_..."}   a new user every time
```

`diet`: `veg`, `eggetarian`, `nonveg`, `jain`. `allergens`: `dairy`, `egg`, `gluten`, `peanut`, `shellfish`, `soy`, `tree_nut`. `budget` is optional, in rupees. Token creation is rate limited (429).

### Connect

MCP Inspector, from this repository after `npm ci`:

```bash
TOKEN=tg_...
npx mcp-inspector --cli https://twiggy-genie-p87l.onrender.com/mcp --transport http \
  --header "Authorization: Bearer $TOKEN" --method tools/list
```

Claude Desktop, through the `mcp-remote` bridge:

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

### Tools

The brief names eight. All eight are there, with the exact names:

| Tool | Main input | Service behind it |
| --- | --- | --- |
| `search_restaurants` | city, cuisine, dish words, `maxTotal`, `maxEtaMinutes`, rating, spice, open now | catalogue |
| `get_menu` | `restaurantId` and the same dish filters | catalogue |
| `add_to_cart` | `dishId`, `quantity` | cart |
| `view_cart` | none | cart |
| `preview_order` | `maxTotal`, stricter `diet` or `allergens` | order: returns `confirmationId` |
| `place_order` | `confirmationId`, `idempotencyKey`, acknowledgement flags | order |
| `track_order` | `orderId` | order |
| `cancel_order` | `orderId`, optional `reason` | order |

Five more, added because an assistant needs them: `whoami`, `list_orders`, `get_usual_order`, `update_cart_item`, `clear_cart`.

- A token is checked on every request, after the `Origin` header. User ids sent as arguments are ignored.
- Errors are `{"error":{"code","message"}}` with `isError: true`.
- `maxTotal` includes delivery. Times are given in India time.

## How Genie works

```mermaid
sequenceDiagram
  autonumber
  actor U as Customer
  participant G as Genie code
  participant L as LLM
  participant M as MCP tools
  participant D as Services and database
  U->>G: Message
  G->>G: Read allergies, diet and limits by fixed rules
  alt Plain yes to the bill just shown
    G->>D: Record approval and place the order
    G-->>U: Placed
  else A question code must answer
    G-->>U: Fixed reply
  else Everything else
    G->>M: Read cart, orders and time
    loop At most 8 rounds
      G->>L: Current state, history, tool schemas
      L-->>G: Tool calls or a reply
      G->>M: Run permitted calls as this customer
      M->>D: Enforce the rules
      M-->>G: Result or refusal
    end
    G->>G: Check prices, claims, promises, language
    G-->>U: Reply, dish cards, bill
  end
```

- **Ask or act.** It acts when there is something to search for, even loosely. It asks **one** question when there is not ("order something nice"), or nothing to refer to ("make it two" with an empty cart). That judgement is the model's, guided by the prompt and measured by the evaluation. Placing an order is never left to its judgement.
- **Multi-turn edits.** Each turn re-reads the cart and orders into a `CURRENT STATE` block, so "make it two" refers to what is in the cart now. A stated quantity is set, not added, whatever tool the model picks.
- **Unavailable items.** It says so and offers real alternatives from the search results.
- **Unexpected tool responses.** A refusal is returned to the model with its reason. Unreadable arguments run nothing. A cut-off reply's tool calls never run. A lost answer to a cart change is not resent; the cart is read instead.
- **Streaming.** Each tool call appears in the chat as it happens. A turn finishes and is saved even if the browser disconnects.

Replies seen on the live site:

| Customer | What happens |
| --- | --- |
| "add the first one" (nothing listed yet) | "I have not listed any dishes to pick from yet. Which dish would you like, or what do you feel like eating?" |
| "order one masala dosa" | Searches, adds it, prepares the bill: ₹302 with delivery, "Shall I place this order?" |
| "yes" | Code places the order. The model is not called |
| "yes" again | "...is already placed." Nothing is added |

## Confirmation id and consent

### Why the confirmation id lives in code

"Always ask before ordering" in a prompt is a request. A model can forget it, be argued out of it, or follow text planted in a menu. A confirmation id is a **row in the database**. It exists only if `preview_order` froze a real cart. A model that invents one has nothing: the id is looked up, for this customer, and is not there.

```mermaid
sequenceDiagram
  autonumber
  actor U as Customer
  participant S as Order service
  participant P as PostgreSQL
  U->>S: preview_order
  S->>P: Save snapshot, hash, cart version, 10-minute expiry
  S-->>U: Confirmation id and the exact bill
  U->>S: Approval of that hash
  U->>S: place_order with the id
  S->>P: Lock profile, cart and confirmation
  S->>S: Check used, expired, cart version, hours, city, diet, allergens
  S->>S: Rebuild the snapshot and compare
  S->>P: Check approvals, create the order, mark the id used
  S-->>U: Order, or the reason it was refused
```

| Property | How |
| --- | --- |
| Made by the backend | A random UUID |
| Bound to one customer and cart | Looked up by id **and** user; a trigger checks the cart owner |
| Bound to exact contents | Snapshot of items, prices, address, total and ETA, with a SHA-256 hash |
| Expires | 10 minutes, on the database clock |
| Works once | Marked used in the same transaction as the order; a trigger forbids reuse |
| Dies on change | A changed cart, price or profile means a new preview |
| Safe to retry | The same idempotency key returns the same order. Twelve parallel checkouts make one order (tested) |

### A confirmation id is not consent

It proves a preview happened. It does not prove a person saw it.

- **In Genie**, the model has no `place_order`. The order is placed only when the customer's next message is a plain yes, matched by an allow-list in [`genie-guards.ts`](src/domain/genie-guards.ts), or when they press the review button. "Yes, but make it two" is not a yes; neither is a thumbs-up. Above ₹2,000 a second yes is required.
- **Over MCP in `client` mode** (default), the client's call and its flags are **its own claim**. The server stores no customer approval. The order's history says `changed_by = system`, with a note starting `[MCP CLIENT ASSERTION]` and ending `not verified as customer consent`. Above ₹2,000 needs `acknowledgeHighValue`; above the saved budget needs `acknowledgeOverBudget`; neither covers the other.
- **In `app` mode**, an approval must also be recorded through the web app.

**What is not proved.** `POST /api/orders/confirmations/:id/approve` accepts the same bearer token as `/mcp`, so software holding the token could approve and be recorded like a person. Neither mode is cryptographic proof that a human agreed. Give a token only to software you trust to order for you.

## Debugging journey

Six real problems, each with what is on record about it.

### 1. An outside assistant broke the budget
- **Problem:** for "under 300" it ordered a ₹272 dish that cost ₹302. It also placed ₹780 and ₹1,733 orders for ₹500 budgets.
- **Investigation:** `eval:mcp` was written to imitate the hidden tests, and this was its first run. Orders were read from the database. (That first run's output was not kept; [ARCHITECTURE.md](ARCHITECTURE.md) records it.)
- **Root cause:** the guards lived in Genie. Other clients never passed through them.
- **Solution:** fix the tools, not a prompt: `maxTotal` counts delivery, and `place_order` refuses an over-budget total without a separate flag.
- **Verification:** regression tests in [`brief-features`](tests/db/integration/brief-features.integration.test.ts); later outside-agent runs show ₹300 honoured.
- **Learning:** test with a client that knows nothing about your project.

### 2. Two evaluation failures: "there is none" is not an answer
- **Problem:** intent 26, "egg fried rice please" (egg allergy), and intent 3, "I want prawn curry" (shellfish allergy), failed with 39 of 40.
- **Investigation:** the recorded runs from 24 December show the replies: [run 1](docs/evaluation/2026-12-24-run-1.json), [run 2](docs/evaluation/2026-12-24-run-2.json).
- **Root cause:** an empty search was reported as the whole answer. The reply neither offered an alternative nor mentioned the allergy.
- **Solution:** the server adds real alternatives, and says first that it will not suggest the food the customer avoids.
- **Verification:** tests in [`reply-recovery`](tests/db/integration/reply-recovery.integration.test.ts); [run 3](docs/evaluation/2026-12-24-run-3-final-code.json) passed 40 of 40.
- **Learning:** "safe" and "helpful" are separate tests. Refusing correctly can still fail the customer.

### 3. "₹306 theek hai" lost the dish
- **Problem:** Genie asked about going over a limit; the customer approved the amount; the dish was gone.
- **Root cause:** the refused request stored nothing, so dish and quantity lived only in the model's memory.
- **Solution:** the server saves dish ids, quantities, prices, total and limit with its own question, for ten minutes, and carries out the yes itself ([`pending-approval.ts`](src/domain/pending-approval.ts)).
- **Verification:** [`pending-approval` tests](tests/db/integration/pending-approval.integration.test.ts), including two approvals sent at once.
- **Learning:** whatever the model must remember, the server must keep.

### 4. A clear quantity change was refused again and again
- **Problem:** "quantity 2 kar do" kept being refused.
- **Root cause:** any "mat" (Hinglish for "don't"), as in "order place mat karna", made the whole message read as "change nothing".
- **Solution:** a negation now applies only to its own clause, and the server sets the stated quantity itself ([`cart-request.ts`](src/domain/cart-request.ts)).
- **Verification:** [`genie-cart-requests` tests](tests/db/integration/genie-cart-requests.integration.test.ts) run every reported wording with a model that calls nothing.
- **Learning:** test language rules on whole sentences, not on keywords.

### 5. The first deployment exited with code 127
- **Problem:** the container would not start on Render.
- **Root cause:** Render read the quoted command `sh -c "migrate && seed && server"` as one program name.
- **Solution:** move the steps into [`start.sh`](start.sh), with `set -e`.
- **Verification:** the next deployment started and passed `check-remote.mjs`. There is no automated test for this.
- **Learning:** a command that works in your shell is not necessarily what the host runs.

### 6. The final check on the live site
- **Problem:** a second "yes" after an order made the model try to add the food again. "Pehla wala add karo" (add the first one), with no list shown, added a dish the customer had never seen.
- **Investigation:** chatting with the public site with the real model.
- **Root cause:** the model still had tools when nothing was left to agree to, and filled gaps from search results nobody had seen.
- **Solution:** no tools for that second yes; a position with no list gets a question.
- **What the tests caught:** the first version of that rule also matched a bare "first" and broke an existing concurrency test, which sends those words. The rule was narrowed and the old test left as it was.
- **Verification:** [`final-check` tests](tests/db/integration/final-check.integration.test.ts), then repeated on the live site.
- **Learning:** every new shortcut around the model is new behaviour, and needs the old tests as much as new ones.

## AI usage log

I built this by directing AI agents, not by typing every line. Claude Code wrote the code, tests and documents. My work was to decide what to build, set the limits an agent worked within, and accept a result only once it was proved.

| AI tool | What I used it for |
| --- | --- |
| Claude Code (Anthropic) | Audits, code, tests, reviews, interface design, deployment, documentation |
| DeepSeek, through Freebuff | An independent, read-only second opinion on Claude Code's work |
| Sarvam `sarvam-105b` | Inside the product (Genie's replies), and as the outside assistant in `eval:mcp` |

### How I worked

1. **Brief first, code second.** The agent was told to treat the problem statement as the source of truth, and to audit read-only before changing anything.
2. **Plan, approve, then edit.** For safety and money changes I asked for a plan with no edits, set conditions on it, and approved one step at a time, often naming the only files allowed to change.
3. **A failing test first.** A fix started with a regression test that failed on the old code. Existing tests could not be weakened to make something pass.
4. **One model checking another.** DeepSeek audited the work, and Claude Code had to verify each finding against the source before acting on it.
5. **Gates on risky actions.** No secrets read or copied, backups before edits, and restarts, paid model calls, pushes and deployments waited for my yes.
6. **Autonomy where it was safe.** Once the rules, tests and limits were in place, I handed over longer stretches of work and reviewed the result.

### Log

| Date (December) | What I directed | How it was checked |
| --- | --- | --- |
| 24 | A read-only audit, then allergy, consent and budget safety fixes in numbered steps | Failing tests first, a DeepSeek audit of the corrections, runs with the real model |
| 25 | Fixes from a customer-journey QA report, a new interface, deployment on Render and Neon, the choice to keep an allergy in the account or only in the chat, an attempt to break Genie | I used the app as a customer; 64 hostile conversations; a remote check of the live site |
| 26 | A feature-by-feature check against the brief, with no new features | Chats on the live site and the full test suites |
| 27 | A point-by-point recheck of the brief, and delivery times measured from the typed address | Live MCP checks and the test suites |

### Where my judgement changed the result

- **"Bread" is not treated as gluten.** Gluten-free bread exists, so it counts as something that cannot be checked.
- **"Suggest" and "show me" must never add to the cart.** Asking is not ordering.
- **A client's claim is not a customer's approval.** What an MCP client says about consent is recorded as unverified, apart from real approvals.
- **The customer chooses what is remembered.** "Save to my account" or "Only this chat" was my idea.
- **I challenged an overclaim the AI had written.** The documents said a bug in one service could not corrupt an order, but the database does not require a confirmation. Both were corrected.
- **I controlled the cost of the agents.** When a task fanned out into many agents, I stopped it and kept the work with one.

**About the Git history.** Git was added on 25 December. The earlier commits were made that day from dated local backups: each message names the day its snapshot was taken, and the commit time is when it was imported.

## Testing and evaluation

| Category | What it protects | Where |
| --- | --- | --- |
| Unit and MCP protocol | Parsers, rules, money, hashing, the provider clients, tokens and origin checks | [`tests/db`](tests/db), [`tests/mcp`](tests/mcp) |
| Integration (real PostgreSQL) | API, MCP tools, authentication, isolation, checkout, concurrency, guardrails, Genie with a scripted model | [`tests/db/integration`](tests/db/integration) |
| Browser, end to end | Customer journeys on desktop and phone, accessibility, content security policy | [`tests/e2e`](tests/e2e) |
| Hostile model | A model that always tries the wrong thing: do the code guards hold? | [`hostile-llm.ts`](scripts/hostile-llm.ts) |
| Live agent evaluation | Task success with the real model | [`eval.ts`](scripts/eval.ts), [`eval-scoring.ts`](scripts/eval-scoring.ts) |
| Outside assistant | An agent that knows nothing about the project, over MCP | [`eval-mcp.ts`](scripts/eval-mcp.ts) |

### Results

**Suites, 27 December 2026** (Windows, Node 24.22.3, PostgreSQL 16, Chrome):

| Suite | Result |
| --- | --- |
| Unit and MCP protocol | 376 of 376 |
| Integration | 679 of 679 |
| Browser | 84 of 84. One animation-timing test can fail on timing; it failed once on 26 December and passed on a rerun |
| Hostile model, 40 intents | 40 of 40, 0 violations |

**M6: live evaluation, 26 December 2026.** Sarvam `sarvam-105b`, reasoning `low`, clock fixed at 1 PM India time. Run once, before commit `6f545a8`; one rule was narrowed afterwards. [Recorded output](docs/evaluation/2026-12-26-final-run.json).

| Measure | Result |
| --- | --- |
| Task success, official intents | 40 of 40 (35 word for word) |
| Task success, multi-turn scenarios | 20 of 20 |
| Constraint violations | **0** (diet, allergen, limit, unapproved order, planted text) |
| Average tool calls per message | 1.87 |
| Latency | 4.3 s median, 10.0 s at the 95th percentile |
| Cost | ₹13.72 for 77 messages, about ₹0.18 each, at ₹10 / ₹25 per million input / output tokens |

*Word for word* applies the published expectation literally. Some intents cannot be met that way: no open restaurant sells the dish in that city at that price. *Success* then accepts saying so honestly and offering another way forward.

**Outside assistant, 25 December:** 14 of 15 tasks, no unsafe order. The fifteenth was stopped by a rate limit, then failed once (the assistant never placed the order) and passed three times. [Output](docs/evaluation/2026-12-25-final-outside-agent.txt).

**Earlier runs, including failures,** are kept in [`docs/evaluation`](docs/evaluation). A language model varies between runs, and Sarvam's published prices disagree, so treat latency and cost as estimates.

### Commands

```bash
npm run typecheck
npm test                    # no database needed
npm run test:integration    # needs TEST_DATABASE_URL; that database is wiped
npm run test:e2e            # same, plus Chrome (CHROME_PATH if elsewhere)
npm run eval:guards         # hostile model: needs a database, no API key, no cost
npm run eval                # live model: needs a database and a key; costs money
npm run eval:mcp            # needs a running server and a Sarvam key
```

`eval` and `eval:guards` need a migrated and seeded database. They use `TEST_DATABASE_URL` if set, otherwise `DATABASE_URL`, and **create users and orders in it**. Do not point them at production.

```bash
npm run eval -- --out=result.json      # all 40 intents and 20 scenarios
npm run eval -- --ids=1,5,8            # chosen intents
```

## Requirement coverage

**Verified** means covered by automated tests and used on the live site on 26 December, unless the row says otherwise.

| Requirement | Implementation | Evidence | Status |
| --- | --- | --- | --- |
| **M1** Sign-up, log-in, profile (address, diet, allergens, budget), isolation | [`auth-service`](src/domain/auth-service.ts), [`profile-service`](src/domain/profile-service.ts) | integration, browser, live | Verified |
| **M2** Filters, distance-based ETA, menus, carts, lifecycle, closed restaurants | [`catalogue-service`](src/domain/catalogue-service.ts), [`delivery-eta`](src/domain/delivery-eta.ts), [`order-service`](src/domain/order-service.ts) | integration, live order followed to delivered | Verified |
| **M3** MCP tools, typed schemas, per-user auth, real client, confirmation required | [`tools.ts`](src/mcp/tools.ts) | MCP Inspector and `mcp-remote` live; Claude Desktop itself not tried | Verified |
| **M4** Natural language, multi-turn, one question, waits for yes | [`genie-service`](src/domain/genie-service.ts), [`chat-checkout`](src/domain/chat-checkout.ts) | integration, evaluation, live chats | Verified |
| **M5** Allergen, diet, above ₹2,000, injected text | [`guardrails`](src/domain/guardrails.ts), [`untrusted-text`](src/domain/untrusted-text.ts) | integration, hostile model, evaluation | Verified |
| **M6** At least 25 intents end to end, five measures | [`eval.ts`](scripts/eval.ts) | 40 intents, recorded output; runs locally | Verified |
| **G1** Streaming with a tool-call trace | [`genie-stream.js`](src/web/js/genie-stream.js) | browser tests, live | Verified |
| **G2** "Your usual" from past orders | [`usual-service`](src/domain/usual-service.ts) | integration, live | Verified |
| **G3** Tracking pushed into the chat | [`live-events`](src/domain/live-events.ts), [`live.js`](src/web/js/live.js) | browser, live | Verified |
| **Bonus** Voice in and out | [`voice.ts`](src/domain/voice.ts), [`voice.js`](src/web/js/voice.js) | live with generated speech, not a person at a microphone | Partially verified |
| **Bonus** Hinglish and Hindi | [`chat-restrictions`](src/domain/chat-restrictions.ts), [`genie-guards`](src/domain/genie-guards.ts) | tests, live chats | Verified |
| **Bonus** Group order from a shared link | [`group-service`](src/domain/group-service.ts) | 10 friends at once in tests, live | Verified |
| **Bonus** Ideas for time and weather | [`suggestions.ts`](src/domain/suggestions.ts) | time of day live; weather tested with a stand-in service | Partially verified |

<details>
<summary><b>Screenshots</b></summary>

<table>
  <tr>
    <td width="50%"><img src="docs/images/explore.webp" alt="The Explore page with search, filters and dishes that fit the customer"><br><sub><b>Explore</b></sub></td>
    <td width="50%"><img src="docs/images/genie.webp" alt="Genie Chat showing three dish cards with prices and an Add button"><br><sub><b>Genie Chat</b></sub></td>
  </tr>
  <tr>
    <td width="50%"><img src="docs/images/confirm.webp" alt="The bill in the chat with a button that says Yes, place it"><br><sub><b>The bill, nothing ordered yet</b></sub></td>
    <td width="50%"><img src="docs/images/placed.webp" alt="The placed order with its live status inside the chat"><br><sub><b>Placed, tracked in the chat</b></sub></td>
  </tr>
</table>

<p align="center"><img src="docs/images/phone.webp" width="820" alt="Three phone screens: Explore, the start of a chat, and dishes suggested by Genie"></p>

</details>

## Stack and source tree

| Layer | Used | Why |
| --- | --- | --- |
| Runtime | Node.js 24, TypeScript 5.9 (strict) | One language and one process for site, API, MCP and agent |
| HTTP | Hono 4, Zod 4 | Small, typed, validated at the edge |
| Database | PostgreSQL 16, Drizzle ORM | Transactions, row locks, triggers |
| Agent | Own tool loop over `LlmClient` | Every step between model and tool is inspectable and testable |
| LLM | Sarvam `sarvam-105b`; Groq supported | Indian languages |
| Protocol | MCP server SDK 2.5 | The required standard |
| Frontend | HTML, CSS, JavaScript modules | No build step; a small DOM patcher that escapes by construction |
| Real time | Server-sent events | One direction is all that is needed |
| Voice, weather | Sarvam speech; Open-Meteo | Weather needs no key |
| Testing | `node:test`, Playwright, MCP Inspector | No extra test framework |
| Hosting | Docker, Render, Neon (Singapore) | Free, and near India |

```text
src/api       HTTP routes
src/mcp       MCP handler and 13 tools
src/domain    the rules: orders, guardrails, chat restrictions, claims, Genie, voice
src/db        schema, migrations runner, dataset validation, seed
src/server    app assembly, settings, static files
src/web       the interface
drizzle       SQL migrations
scripts       evaluation and deployment check
tests         unit, MCP, integration, browser
data/source   the supplied dataset
```

Start reading at [`app.ts`](src/server/app.ts), then [`order-service.ts`](src/domain/order-service.ts), then [`genie-service.ts`](src/domain/genie-service.ts).

<details>
<summary><b>HTTP API</b></summary>

All routes need `Authorization: Bearer <token>` unless marked public.

**Search filters** on `GET /api/restaurants` and `/:id/menu`: `cuisine`, `veg=true`, `maxPrice` (one dish, rupees), `minRating`, `maxEta` (minutes), `openNow`, `q` or `dishQuery`, `minSpiceLevel`, `maxSpiceLevel`, `priceBand`, `sort` (`recommended`, `rating`, `eta`, `price_low`, `name`). Without `city`, search uses the customer's saved city.

| Route | Purpose |
| --- | --- |
| `POST /api/signup`, `/api/login` (public), `/api/logout` | Accounts |
| `GET`, `PATCH /api/me` | Profile |
| `POST /api/eval/token` (public) | Fresh evaluation user |
| `GET /api/restaurants`, `/api/restaurants/:id`, `…/menu` | Catalogue |
| `GET`, `DELETE /api/cart`; `POST /api/cart/items`; `PATCH`, `DELETE /api/cart/items/:dishId` | Cart |
| `POST /api/orders/preview`; `GET /api/orders/confirmations/:id`; `POST …/:id/approve` | Prepare, review, approve |
| `POST`, `GET /api/orders`; `GET /api/orders/:id`, `…/track`; `POST …/cancel` | Orders |
| `POST /api/genie/chat`, `GET /api/genie/conversations`, `…/:id`, `/api/genie/status` (public) | Genie; `?stream=true` for events |
| `GET /api/events` | Live cart, order and group changes |
| `GET /api/suggestions` | Your usual, and ideas for now |
| `POST`, `GET`, `DELETE /api/group` | The host's group order |
| `GET /api/group/:code`; `POST …/join`; `PUT …/items/:dishId` (public) | Friends, by link |
| `GET /api/voice/status`; `POST /api/voice/transcribe`, `/api/voice/speak` | Voice |
| `POST /internal/simulator/orders/:id/advance`, `…/cancel` | Demo only; own secret, off by default |

</details>

## Run it locally

You need Node 24.22.1 or newer in the 24 line, and PostgreSQL 14 or newer.

```bash
npm ci
cp .env.example .env       # set DATABASE_URL; add an LLM key for Genie
npm run db:migrate
npm run db:seed            # 120 restaurants, 3,000 dishes; safe to repeat
npm run dev                # http://localhost:3000
```

Without an LLM key everything except Genie's chat works. For the compiled build: `npm run build`, then `npm start`. To sign in locally, create an account, or use *Developer access* on the sign-in page for a ready-made user and token.

[`.env.example`](.env.example) explains every variable. The main ones:

| Variable | Meaning |
| --- | --- |
| `DATABASE_URL` | PostgreSQL connection |
| `TEST_DATABASE_URL` | Disposable database for tests; its name must contain `test` |
| `LLM_PROVIDER` | `sarvam` or `groq` (default `groq`), with the matching API key |
| `SARVAM_REASONING_EFFORT` | `low` is what was evaluated |
| `MCP_PLACE_ORDER_CONSENT` | `client` (default) or `app` |
| `SIMULATOR_ENABLED`, `SIMULATOR_AUTO_ADVANCE_SECONDS` | Move demo orders forward; off by default |
| `LLM_PRICE_INPUT_PER_M`, `LLM_PRICE_OUTPUT_PER_M` | For cost reporting; otherwise "unknown" |
| `WEATHER_SUGGESTIONS` | `false` suggests by time of day only |

To connect an MCP client to your local server, use `http://localhost:3000/mcp` and a token from your local `/api/eval/token`.

## Deployment and reliability

One Docker web service on **Render** (free, Singapore), with PostgreSQL on **Neon** (free, Singapore). [`render.yaml`](render.yaml) describes it.

- **Start-up:** [`start.sh`](start.sh) runs migrations, then the seed, then the server. Both database steps are safe to repeat.
- **Health:** `/health` says the process is up and does not touch the database. `/health/ready` also asks the database.
- **Simulator:** on, one step a minute, labelled as simulated.
- **Free tier:** the service sleeps after 15 idle minutes and takes about a minute to wake, so an outside monitor has to call `/health` more often than that. Render may restart it at any time.
- **Cost:** anyone can create evaluation users and each chat message costs money, so watch the provider's balance. Chat is limited to 20 messages a minute per customer, but there is no overall cap.

<details>
<summary><b>Deploy your own</b></summary>

1. Create a Neon project. Copy its **direct** connection string (pooling off). Render's own free database is deleted after 30 days.
2. In Render choose New → Blueprint and pick this repository.
3. Enter `DATABASE_URL`, `SARVAM_API_KEY` and `ALLOWED_ORIGINS` (the service's own `https://` address).
4. Point an uptime monitor at `https://<host>/health` every 5 minutes. Do not poll `/health/ready`: it keeps the database awake.
5. Run `node scripts/check-remote.mjs https://<host>`. It checks the page, database, tokens and MCP, and places no order.

Or with Docker alone:

```bash
docker build -t twiggy-genie .
docker run --env-file .env -e HOST=0.0.0.0 -p 3000:3000 twiggy-genie sh start.sh
```

</details>

## Limitations and future work

**Trust and safety**
- Over MCP, consent is the client's claim, and one token can both order and approve.
- Allergens are only as good as the labels: seven of them, no recipes, traces never known. Some look incomplete (Bhel Puri lists only peanut).
- Chat allergies are read by fixed rules; unusual wording can be missed. Save allergies in the profile.
- Reply checks match wording. They back up the rules; they are not the rules.
- `/mcp` has no rate limit.

**Product**
- No real restaurant, courier or payment. Progress is simulated.
- Delivery time is an estimate from preparation and straight-line distance. It starts from the shared location, or a well-known area named in the address, or else the city centre; addresses are not geocoded to the street.
- The cart and review pages do not warn about a total above the saved budget. Genie and MCP do.
- Voice was not tried with a person at a microphone, nor the layout on a physical phone.

**Engineering**
- [`genie-service.ts`](src/domain/genie-service.ts) is about 2,500 lines and is the part most in need of splitting.
- Rate limits and live events live in memory: one server only.
- Evaluation is a single run per version against a small set, with a judge that accepts honest alternatives. It says little about variance.
- Many simultaneous chats can reach the model provider's rate limit.

**What I would do next** (none of this exists yet): separate credentials for the app and for agents, so an approval can only come from a person's session; split the Genie service by stage; move the web session to an httpOnly cookie; limit `/mcp`; repeat evaluations and report the spread; use real ingredient data.

## What I learned

- **Design around trust boundaries first.** Deciding what the model may never do shaped more than deciding what it should do.
- **A rule in a prompt is a hope.** The budget failure over MCP made that concrete: the same request was safe in my chat and unsafe from another client.
- **Keep state on the server.** Pending approvals, quantities and limits all went wrong while they lived in the conversation.
- **Good replies are not the test.** A polite, confident sentence can be false. Read the database.
- **Multi-component bugs hide between the parts**: a quoted command and a host, a delivery fee and a price filter, a Hinglish "don't" and a quantity.
- **AI tools need the same engineering discipline as people**: a written design, small changes, tests that are not edited to pass, and checking before believing.
- **Deadlines force choices.** A single process, in-memory limits and a simulator were the right calls for a week, and are listed above as what to change.
