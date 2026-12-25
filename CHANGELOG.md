# Changelog

## New interface (25 December 2026)

Only `src/web` and its tests changed: no API, database, MCP or safety rule.

### Changed
- **Every customer screen was redesigned**: sign-in and sign-up, Explore, menus, the dish dialog, cart, review, tracking, My Orders, Genie, account and group orders, with one set of colours, type and controls.
- **Genie explains itself in plain words** ("Looked through restaurants"). Exact tool names and arguments are off by default; switch them on under Developer access.
- Dishes Genie suggests can be added, increased and removed on their cards.
- Tracking fills the table as the server records each step. Nothing is shown ahead of it.
- Screens update in place, so photos do not reload and the keyboard keeps its position.
- Photos for 18 more dishes, small versions for lists, and a "Photo credits" page.
- Motion stops for people who ask their device for less of it.

### Fixed
- The message naming dishes left out of "Order again" could be hidden by the page change that followed it.

## Safety and reliability pass (23 and 24 December 2026)

### Added
- **Allergies and diets said in chat** apply at once to search, menus, carts, previews, orders and MCP, in English, Hinglish and Hindi.
- **A separate yes for an allergy the data cannot check**, asked by Genie for one prepared order. Every other checkout refuses.
- **Genie can save an allergy or stricter diet, or end one said in chat**, each only after its own question and a clear yes.
- MCP: `preview_order` takes `diet` and `allergens` and returns `restrictionsApplied`; everyday allergen words ("milk", "groundnut", "wheat") work.
- Limits on new accounts and evaluation tokens.
- A second Sarvam model rewrites a reply that was cut off; the server words it itself if that fails.
- Two evaluation scenarios, a report of the simulated clock, and `scripts/check-remote.mjs` rebuilt to check a deployment.

### Fixed
- An MCP order above ₹2,000 and above the budget needed only one flag; it needs both. Client claims are stored as claims, never as approval.
- "Yes, but make it two" and a yes with another amount no longer place the order shown.
- A price limit now lasts until an order is placed; a bare yes never raises it.
- "Suggest" and "show me" no longer change the cart.
- Planted restaurant descriptions are no longer sent to MCP clients either.
- Questions about ingredients are answered from the labels, never by the model. Prices are no longer said to include delivery when they do not.
- "Don't cancel my order" counted as a request to cancel.
- A returning customer was not told that a claimed order had not been placed.
- A dish the city does not have now comes with real alternatives.
- `clear_cart` ignored unknown fields; `cancel_order` failed without a reason.
- "Lowest price" sorted restaurants by price band. It now goes by the cheapest matching dish, which is also listed first.
- Genie could show an "Add" card for a dish its reply never offered. Dish, restaurant and price must now belong to the same written option.
- A failed "Order again" emptied the cart and said nothing. The earlier cart is kept, and the order page explains and offers a retry.
- Two options of one dish could share a label; they now carry the recorded fact that differs. The Genie message box has its own row on phones.
- Many clear allergy statements restricted nothing ("peanuts could kill me", "leave out peanuts", "मुझे दूध नहीं पचता"). Unclear ones now apply too, and Genie asks about them.
- Promises such as "none of these have peanuts" reached the customer, and taking others out left half sentences.
- Screens said "Fits your preferences" and blamed the saved profile for something only said in chat.

### Changed for API users
- Unknown fields on the MCP ordering tools are refused with `UNKNOWN_FIELD`.
- `UNVERIFIED_ALLERGEN` and `ALLERGY_UNSPECIFIED` are new refusals after a customer has told Genie about such an allergy.
- No migration and no new package.

## Good-to-have and bonus features (22 December 2026)

### Added
- **"Yes" in the chat places the order**, in code. Above ₹2,000 it asks a second time.
- **Live cart beside the chat** and a readable list of tool calls.
- **Order progress pushed into the chat** over server-sent events.
- **Your usual**, learned from past orders: in Explore, in Genie and as the MCP tool `get_usual_order`.
- **Voice**: speak to Genie and hear the reply (Sarvam; the browser's own speech as a fallback).
- **Group orders**: friends add dishes through a shared link.
- **Ideas for the time of day and the weather.**
- `npm run eval:mcp`: an outside assistant tries 15 ordering tasks with traps. Two more evaluation scenarios.
- MCP: `maxTotal` (delivery included) on search, menu and preview; `whoami` returns the profile.

### Fixed
- Genie read delivery times aloud in UTC ("4:11 PM" for 9:41 PM). MCP tools now give India time.
- Genie showed the long internal order id; it now shows the same short number as My Orders.
- Friends adding dishes to a group order at the same moment could get an error.

### Changed
- **`MCP_PLACE_ORDER_CONSENT` now defaults to `client`**, as in the brief's contract. Set `app` for the earlier behaviour.
- **MCP orders above the saved budget** are refused until the client sends `acknowledgeOverBudget: true`.
- `render.yaml` expects an outside database (Neon), because Render's free one is deleted after 30 days.
- The simulator stops querying the database while no order is open.
- Migration `0007` adds the group order tables. Existing data is kept.

## Round 2 final (22 December 2026)

### Fixed
- **Dataset**: official intent 5 had been edited (Pune changed to Hyderabad). Restored.
- **Delivery time** was preparation plus a fixed 20 minutes. It now uses distance, and says from where.
- **Genie's failures looked like blank replies**: stream error events had no type.
- **Genie did not know about placed orders**, could not reduce or remove dishes, and could cancel an order nobody asked to cancel.
- **"Under ₹300"** was only a request to the model. It is now enforced in code.
- **Genie answered English messages in Hindi**, mentioned refunds, and could not tell a closed restaurant from a missing one.
- **MCP orders could never be completed** from an outside client: there was no way to see or approve them. Added a review page and an explicit consent setting.
- **Retrying a checkout** returned an error instead of the order that had been placed.
- **Hidden dishes** were left out of menus without saying so; long lists were cut silently.
- "Veg only" failed for Jain customers; `%` and `_` acted as wildcards; word order mattered in search.
- Database lock timeouts were reported as server faults; they are now "busy, try again".
- Password hashing could run more jobs at once than intended. Shutdown could hang.
- Cost was shown as 0 when the price was unknown.
- The production image could not run migrations, and the Render file was from an early phase.

### Added
- New interface with four sections (Explore, Genie Chat, Cart, My Orders), accounts, history, live tracking and voice typing.
- MCP tools `list_orders`, `update_cart_item`, `clear_cart`; `snake_case` arguments.
- Optional customer location; restaurant name and expected time on orders.
- Sign-in and chat limits, security headers, request size limit, `/health/ready`.
- Automatic order progress for demos, labelled as simulated.
- Regression, browser and scorer tests; a rebuilt evaluation with an independent judge and a hostile-model run.
- `ARCHITECTURE.md`.

### Changed for API users
- `GET /api/restaurants` also returns `total`, `hasMore` and sometimes `closedMatches`; open restaurants come first.
- Menus also return `totalDishes`, `hiddenByPreferences`, `hiddenByFilters`, `isPartialMenu`.
- In Genie's `done` event, `cart` is `null` when the turn did not touch it, and `estimatedCostUsd` is `null` when unknown.
- Migration `0006` adds customer coordinates and the order's estimated time. Existing data is kept.
