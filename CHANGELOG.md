# Changelog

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
