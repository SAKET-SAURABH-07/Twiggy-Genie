# Milestone 2 security and architecture design

> **Historical design note.** Everything marked "not implemented" below has since been built, with small differences.
> For how it works now, read [ARCHITECTURE.md](../ARCHITECTURE.md).

Status: **design only, pending independent review and explicit approval.** Nothing in
this document is implemented in Stage 1.5. The existing migrations
`drizzle/0000_initial_schema.sql` and `drizzle/0001_order_lifecycle_guards.sql`
are immutable; all schema changes described here are proposed for a single future
`0002` migration during Milestone 2.

Related implemented Stage 1.5 boundaries:

- `src/domain/auth.ts`: awaited-capable `TokenVerifier` contract, principal
  validation and canonical UUID guards (`isUuid`, `toDatabasePrincipal`,
  `requireDatabasePrincipal`, `DatabaseIdentityError`).
- `src/mcp/handler.ts`: always `await`s verification and rejects Promise results
  that do not resolve to a valid unexpired principal.
- `src/db/auth-token-verifier.ts`: async `auth_tokens`-backed verifier that
  rejects missing, expired and revoked tokens.
- `src/api/auth.ts`: REST bearer boundary that maps authentication failures to
  `401` and non-UUID database identities to a controlled `403`.
- `src/domain/tool-call-metadata.ts`: metadata redaction covering
  `password_hash`, `token_hash`, headers, nested values, arrays, casing and
  embedded `tg_` tokens.

## 1. Password preparation (not implemented)

Passwords are low-entropy user-chosen secrets. They must never use `hashToken`
(fast SHA-256 is only for high-entropy random bearer tokens) and must not use
synchronous hashing on the request path.

### 1.1 Parameters and stored format

Use Node's built-in `crypto.scrypt` (no new dependency). Initial policy, to be
benchmarked on the target host before lock-in:

| Item | Proposed value |
| --- | --- |
| KDF | `crypto.scrypt` (async callback/promisified form) |
| Salt | `randomBytes(16)` per password (>= 16 bytes; never global or reused) |
| Cost `N` | `32768` (2^15) |
| Block size `r` | `8` |
| Parallelism `p` | `1` |
| Derived key length | `64` bytes |
| `maxmem` | Explicit, e.g. `64 * 1024 * 1024` (>= `128 * N * r` plus headroom). Node's default is too small and must not be relied on. |
| Version | `1`, encoded in the stored string |

Self-describing, versioned stored value (no separate salt column required):

```
scrypt$v=1$N=32768,r=8,p=1,keylen=64$<salt-base64url>$<hash-base64url>
```

The parser only accepts `v=1`, the exact parameter set above (or an explicitly
listed bounded policy set), `N` a power of two within bounds, `r`/`p`/`keylen`
within bounds, and base64url salt/hash of the expected decoded lengths. Rejecting
unknown parameters prevents an attacker-controlled database value from turning
verification into a memory/CPU denial of service. A successful login against an
older allowed policy rehashes on the next successful login with the current
policy.

### 1.2 Verification and failure behaviour

1. Look up the user by normalized lower-case email. If there is no user or no
   `password_hash`, still run a dummy scrypt verification against a fixed valid
   hash with the current parameters.
2. If a hash exists, parse it, derive `keylen` bytes with the stored parameters
   and compare buffers with `crypto.timingSafeEqual` only after confirming both
   buffers have equal length. Length/parse failures are a normal verification
   failure.
3. Every failure (unknown email, missing password, wrong password, malformed
   stored hash, timing-pad path) returns the same generic client error (for
   example `401 INVALID_CREDENTIALS` with "Email or password is incorrect") and
   never logs the password or hash.
4. Apply login rate limiting/backoff keyed by account and by source before
   spending scrypt work. Do not reveal whether the email exists in status,
   message, headers or timing.

### 1.3 Concurrency and resource bounds

A scrypt call with `N=32768, r=8` allocates roughly 32 MiB of native memory and
runs on the libuv thread pool. An unbounded number of simultaneous logins could
exhaust memory or starve DNS/file/other crypto work.

- Use `crypto.scrypt` asynchronously; never `scryptSync` in a request handler.
- Put password hashing/verification behind a process-wide semaphore smaller than
  the libuv pool (for example 2-4 concurrent operations, configurable), with a
  bounded queue.
- When the queue is full, fail fast with a controlled retryable response (for
  example `503` / `429 Retry-After`) rather than queuing indefinitely.
- Size container/process memory for `max_concurrency * maxmem` plus headroom.
- Cap request body size and password length in bytes (for example 8-128
  characters, at most 1024 UTF-8 bytes) before deriving; do not trim or otherwise
  silently alter a valid password.

### 1.4 Storage and token issuance

- Milestone 2 may add a nullable `users.password_hash text` column (users
  without password credentials remain possible). It is never returned by any
  API, never placed in tool-call metadata, and must not be logged.
- Session/API bearer tokens remain random `tg_...` values stored only as SHA-256
  hashes in `auth_tokens` with expiry and revocation. `hashToken` stays scoped to
  those tokens.
- Password change/reset revokes existing `auth_tokens` for the user and replaces
  the hash in one transaction.

### 1.5 Tests to add in Milestone 2

Hash round-trip and unique salt per call; wrong password; malformed/unknown hash
version and out-of-bounds parameters rejected without invoking scrypt; dummy
verification called for unknown email; equal-length timing-safe comparison;
semaphore bound (no more than N active scrypt calls and queue overflow fails
fast); generic messages/statuses for unknown vs wrong credentials; no password
or hash in logs/errors/JSON responses.

## 2. Profile restrictions and mutation boundaries (not implemented)

### 2.1 REST-only profile mutation

- `GET`/`PATCH` (and signup-time creation) of `user_profiles` are REST endpoints
  authenticated with a database bearer principal (`src/api/auth.ts`). Mutations
  require a canonical UUID user id; Phase 0 static ids cannot reach them.
- No MCP tool, resource or prompt may create or mutate `name`, `delivery_address`,
  `city`, `dietary_preference` or `allergens`. If MCP later needs a profile view,
  it is read-only and uses the same authenticated user identity; it cannot pass
  another user id.
- Profile writes are validated strictly: diet must be one of the enum values;
  allergens are trimmed, lower-cased and deduplicated with non-empty bounded
  strings (free-form values outside the dataset vocabulary remain allowed);
  address/city are non-blank with length limits.

### 2.2 Request filters only tighten

Saved profile restrictions are the baseline. Per-request filters are merged as
additional constraints only; they can never relax the profile.

- Diet strictness lattice: `jain` is stricter than `veg`, which is stricter than
  `eggetarian`, which is stricter than `nonveg`.
- Effective diet is the stricter of the saved preference and any requested
  filter. A request that asks for a looser diet than the saved profile is
  rejected with a controlled `422` (or ignored, never used to relax); it is not
  silently widened.
- Effective allergens are the **union** of saved profile allergens and request
  allergens. A request cannot remove a saved allergen.
- Dish eligibility: `nonveg` allows any `veg_type`; `eggetarian` allows `veg` and
  `egg`; `veg` allows `veg`; `jain` additionally requires `jain_friendly = true`
  (and `veg`). Any intersection between effective allergens and `dish.allergens`
  makes the dish ineligible. Unknown free-form profile allergens simply do not
  match dataset enum allergens unless mapped explicitly.
- Delivery address and city always come from the saved profile. Request
  parameters or model/tool arguments cannot override delivery address/city for
  a cart or order; checkout snapshots the saved values. Search filters may not
  bypass profile restrictions.

### 2.3 Revalidation and confirmation invalidation

- Cart add/update and preview creation re-read the saved profile and reject
  ineligible items. Existing cart reads may flag items that became ineligible
  after a profile change.
- Checkout re-reads the profile under lock and revalidates every line against
  current diet/allergens, address and city. The approved snapshot must match the
  freshly recomputed snapshot; any difference fails the checkout and requires a
  new preview/approval.
- A profile change to any relevant field (`dietary_preference`, `allergens`,
  `delivery_address`, `city`) invalidates all unconsumed `order_confirmations`
  and their approvals for that user in the same transaction. Placed orders and
  consumed confirmations are historical records and are never altered.
- Proposed DB support for invalidation is in section 7. Even without it,
  checkout's fresh read and snapshot comparison fail closed on any drift.

## 3. Preview, approval and high-value consent (not implemented)

### 3.1 Preview is not consent

Creating a preview/confirmation row (with a `preview_snapshot`, `cart_version`
and `expires_at`) is informational only. It creates no order, consumes nothing,
grants no approval and is not sufficient for checkout. A separate, explicit
approval step is always required.

### 3.2 Separate REST approvals

Approvals are REST-only. They must never be exposed as MCP tools, resources or
prompts, and tool-call metadata must not carry approval credentials.

- Normal approval: `POST /api/v1/order-confirmations/:id/approve` (REST bearer,
  canonical UUID principal). The request must include the confirmation's
  `snapshot_hash`; the server records one immutable `NORMAL` approval bound to
  that confirmation and hash. The user must own the confirmation, and it must be
  unconsumed and unexpired at approval time (checked with `clock_timestamp()`).
- High-value acknowledgement: only when the recomputed total exceeds
  ₹2,000.00, a second, distinct REST call
  `POST /api/v1/order-confirmations/:id/high-value-acknowledgement` with the same
  `snapshot_hash` records one immutable `HIGH_VALUE` approval. It is rejected for
  totals at or below the threshold and cannot substitute for the normal approval.
- Both endpoints reject unknown/unowned/consumed/expired confirmations and hash
  mismatches with generic controlled errors. Preview/approval responses never
  echo another user's data.

### 3.3 High-value threshold

All money is integer paise. The delivery fee is ₹30 = `3000` paise and is part of
the comparison:

```
subtotal_paise = sum(dish.unit_price_paise * quantity)
delivery_fee_paise = 3000
total_paise = subtotal_paise + delivery_fee_paise
high_value_acknowledgement_required = total_paise > 200000
```

| Subtotal | Delivery fee | Total | Extra acknowledgement |
| --- | --- | --- | --- |
| ₹1,970.00 (`197000`) | ₹30.00 (`3000`) | ₹2,000.00 (`200000`) | **Not required** (equal to threshold) |
| ₹1,970.01 (`197001`) | ₹30.00 (`3000`) | ₹2,000.01 (`200001`) | **Required** (strictly greater) |
| ₹2,000.00 (`200000`) | ₹30.00 (`3000`) | ₹2,030.00 (`203000`) | **Required** |

Preview stores `delivery_fee_paise`, `total_paise` and a boolean
`high_value_acknowledgement_required` derived from integer paise. Checkout
recomputes them from fresh data and requires a matching `HIGH_VALUE` approval
whenever the recomputed `total_paise > 200000`. A price increase from exactly
₹2,000.00 to above it changes the snapshot, so the stale approval fails snapshot
comparison and a new preview plus acknowledgement is required.

### 3.4 Approval bound to the exact snapshot

- The canonical snapshot includes a schema version, confirmation/cart ids,
  cart version, restaurant id, every line (dish id, name snapshot, quantity,
  unit price paise, line total paise), subtotal/fee/total paise, delivery
  address/city, profile diet/allergen snapshot, restaurant availability/ETA, and
  the high-value flag.
- `snapshot_hash = lower-case hex SHA-256` of the UTF-8 canonical JSON (keys
  sorted recursively, no insignificant whitespace). The hash is stored with the
  confirmation and returned to the REST client; approvals store the same hash.
- Checkout recomputes the canonical snapshot from fresh locked reads and
  compares it to `preview_snapshot` and `snapshot_hash`, then requires approval
  rows whose `snapshot_hash` equals that hash. Editing any field invalidates the
  hash; there is no partial approval of a changed snapshot.

### 3.5 What REST bearer approval does and does not prove

Using REST for approval and excluding it from MCP separates the approval
protocol from the assistant/tool surface: a tool call cannot silently approve or
place an order on the user's behalf through `/mcp`. It is **not** cryptographic
proof that a human personally performed the action. A bearer token is a
capability, and any client, script or compromised tool that holds it can call the
REST endpoints. No biometrics, hardware key or interactive user presence is
claimed. Rate limits, short confirmation expiry, audit timestamps, strict scope
separation (approval tokens/scopes distinct from MCP read/tool credentials if
desired) and client/UX care reduce accidental automation, but the security
boundary is the REST credential and protocol separation.

## 4. Atomic checkout transaction (not implemented)

Checkout is one PostgreSQL transaction. Any failure rolls back the order, items,
history, confirmation consumption and cart conversion together.

### 4.1 Lock order and isolation

Use `READ COMMITTED` with explicit row locks and bounded `lock_timeout` /
`statement_timeout`. Define one global lock order for profile, cart, checkout
and cart-item writes:

1. `user_profiles` row for the user (`FOR SHARE` during cart/checkout
   validation; `UPDATE` locks it exclusively during profile changes).
2. `carts` row (`FOR UPDATE`) — the single user cart referenced by the
   confirmation, verified by `user_id`/`cart_id`. Every cart mutation and every
   `cart_items` write must also acquire this cart row lock in the same order.
3. `order_confirmations` row (`FOR UPDATE`).
4. `order_confirmation_approvals` rows (read after confirmation lock; any
   concurrent approval writer takes the confirmation lock first, so states are
   serialized).
5. Insert `orders`, `order_items`, `order_status_history`; consume confirmation;
   convert cart.

The profile lock is first so a profile update invalidating confirmations cannot
deadlock with checkout waiting for the profile. Cart item writers must lock the
parent cart row in a `BEFORE INSERT OR UPDATE OR DELETE` trigger (proposed
`0002`) and reject non-`ACTIVE` carts; this both enforces the lock order and
prevents an item write from committing after conversion.

### 4.2 Steps

1. Authenticate the REST bearer token with `await`; reject missing/invalid/
   expired/revoked tokens (`401`) and non-UUID principals (`403`). Parse the
   confirmation id and request fields strictly; never trust client totals,
   prices, eligibility or snapshot contents.
2. Begin transaction, apply timeouts.
3. Lock profile: `SELECT ... FROM user_profiles WHERE user_id = $userId FOR SHARE`.
   Missing profile fails cleanly.
4. Lock cart via the confirmation, then lock the confirmation:
   `SELECT c.* FROM carts c JOIN order_confirmations oc ON oc.cart_id = c.id WHERE oc.id = $id AND oc.user_id = $userId FOR UPDATE OF c`,
   then `SELECT * FROM order_confirmations WHERE id = $id AND user_id = $userId FOR UPDATE`.
   Ensure the confirmation still references the locked cart and belongs to the
   user; otherwise fail generically.
5. Fresh reads under the locks: cart row, `cart_items` joined to `dishes` and
   `restaurants`, `user_profiles`, and approval rows. Because all relevant
   writers take the cart row lock, these reads see a stable cart version.
6. Fetch locked confirmation and approvals; check `consumed_at IS NULL`,
   `order_id IS NULL`, ownership, cart `status = 'ACTIVE'`,
   `cart.version = confirmation.cart_version`.
7. **Expiry after locks using PostgreSQL wall-clock:**
   `SELECT expires_at > clock_timestamp() FROM order_confirmations WHERE id = $id`.
   `now()`/`transaction_timestamp()` is fixed at transaction start and is stale
   after lock waits; `clock_timestamp()` reflects the time after every lock and
   fresh read. If false, abort (`409 CONFIRMATION_EXPIRED`).
8. Revalidate the restaurant: exists, `is_open = true`, and the current
   business-local time (IST/Asia/Kolkata for the v1 Indian cities) falls within
   `open_hours`; windows ending earlier than they start cross midnight
   (`18:00-02:00`). If either `is_open` or the hours check fails, abort and
   require a new preview.
9. Revalidate profile restrictions for every cart line: diet lattice and
   Jain flag, allergen intersection, dish exists, dish belongs to the cart's
   restaurant (also enforced by trigger), delivery address/city non-blank and
   equal to the saved profile values captured in the snapshot. Any violation
   aborts.
10. Recompute money from fresh database prices in **integer paise**, never
    floating point or JS decimal arithmetic: parse `numeric(10,2)` strings as
    `whole * 100 + cents`, require safe integers within `numeric(10,2)` bounds,
    multiply by integer quantities, sum line totals, add `3000` paise delivery
    fee, and format back to `numeric(10,2)` strings only for SQL parameters.
11. Build the canonical fresh snapshot, compare it byte-for-byte/canonical-JSON
    with `preview_snapshot` and compare its SHA-256 with the stored
    `snapshot_hash`. Any difference (price, dish name, opening/ETA, address,
    restrictions, cart version, fee, total) aborts with
    `409 SNAPSHOT_MISMATCH`; no order is written.
12. Verify approvals: a `NORMAL` approval bound to the exact `snapshot_hash` is
    always required; a `HIGH_VALUE` approval bound to the same hash is required
    iff recomputed `total_paise > 200000`. Missing approvals abort with a
    controlled error. Because the snapshot includes the total, a total crossing
    the threshold cannot reuse an old approval.
13. Insert `orders` with `PLACED`, the computed subtotal/delivery fee/total
    strings, delivery address/city/instructions from the approved snapshot.
    The `orders_guard_status` trigger permits only `PLACED` on insert.
14. Insert `order_items` snapshots (dish id nullable on future dish deletion,
    dish name, unit price, quantity) and the initial `order_status_history` row
    (`from_status NULL`, `to_status 'PLACED'`, `changed_by 'customer'`).
15. Consume the confirmation in one conditional update, returning the row:
    `UPDATE order_confirmations SET consumed_at = now(), order_id = $orderId WHERE id = $id AND user_id = $userId AND consumed_at IS NULL AND order_id IS NULL AND expires_at > clock_timestamp() AND cart_id = $cartId AND cart_version = $cartVersion RETURNING id`.
    Using `consumed_at = now()` is required by the existing
    `order_confirmations_guard` trigger, which also rechecks
    `expires_at > now()`. The `clock_timestamp()` predicate is the authoritative
    post-lock expiry check; if it rejects after a lock wait, the whole
    transaction (including the order) rolls back. Exactly one row must be
    returned.
16. Convert the cart:
    `UPDATE carts SET status = 'CONVERTED' WHERE id = $cartId AND user_id = $userId AND status = 'ACTIVE' AND version = $cartVersion RETURNING id`.
    The existing update trigger bumps `version` and `updated_at`; exactly one row
    must be returned. The remaining active cart is now consumed; the partial
    unique index allows a new `ACTIVE` cart later.
17. Commit. Only after commit is the order visible. Map lock/constraint/unique
    failures to controlled errors; never expose raw PostgreSQL messages or
    parameter values.

### 4.3 Concurrency cases the design must pass

- Two simultaneous checkouts of the same confirmation: both lock the same cart/
  confirmation; one consumes and converts, the other sees non-active cart/
  consumed confirmation or zero updated rows and rolls back. No duplicate order.
- Cart item add/quantity update/delete during checkout: item writer waits on
  the cart row lock; after conversion it sees `CONVERTED` and is rejected
  (requires the proposed `0002` cart-item trigger). Before checkout locks, its
  committed change bumps `cart_version` and checkout fails the version/snapshot
  comparison.
- Profile update during checkout: exclusive profile lock vs checkout's share
  lock serializes them; later checkout sees changed data and fails snapshot
  comparison, earlier checkout commits an order with the profile it validated,
  then profile invalidation only removes still-unconsumed confirmations.
- Approval racing with checkout: approval takes the confirmation lock first; if
  it commits before checkout's read, checkout sees it; otherwise checkout sees it
  missing and fails (or after consumption the approval is rejected).
- Confirmation expires while waiting on locks: post-lock `clock_timestamp()`
  check rejects it even though `now()` may predate expiry.
- Price or hours drift between preview and checkout: fresh reads and snapshot
  comparison reject; no order is created.

## 5. Order simulator isolation (not implemented)

The simulator is an internal testing/demo surface, not a customer or MCP feature.

### 5.1 Disabled by default and activation rules

- `SIMULATOR_ENABLED` is unset/false by default; without it no simulator routes
  or services are mounted and startup behaves exactly as without the simulator.
- If `NODE_ENV=production`, enabling also requires an explicit second opt-in
  `SIMULATOR_ALLOW_PRODUCTION=true`; otherwise startup fails closed with a clear
  configuration error (never silently starts).
- If `SIMULATOR_ENABLED=true`, dedicated credentials such as
  `SIMULATOR_AUTH_TOKENS` (or a single high-entropy secret) are required;
  missing/blank credentials fail startup. `SIMULATOR_ALLOW_PRODUCTION` without
  `SIMULATOR_ENABLED` is rejected as misconfiguration.
- Configuration is validated at startup and secrets are never logged or echoed.

### 5.2 Dedicated namespace and authentication

- Code lives in its own module (`src/simulator/`), with its own environment
  variables (`SIMULATOR_*`), its own strict zod schemas and its own tests.
- Routes are mounted under an internal-only namespace such as
  `/internal/simulator/v1/...` (ideally on a separately bound internal host/
  port, default loopback or private network), never under `/mcp` and never
  registered in `tools.ts`, MCP resources or prompts. The MCP tools list must
  contain no simulator tool in any mode.
- Simulator auth is separate from customer bearer tokens and `auth_tokens`.
  Customer/MCP tokens are rejected; simulator credentials use a distinct
  secret/audience and constant-time comparison (or hashed storage). No browser
  CORS is enabled; access should also be restricted at the network/proxy layer.
  Requests are rate-limited and generate no-store responses.
- Startup logs only a boolean/mode indicator, never credentials or order data.

### 5.3 One transition per request with concurrency check

Proposed endpoint: `POST /internal/simulator/v1/orders/:orderId/transitions` with
strict body `{ from_status, to_status }`.

- Allowed simulator transitions are a fixed forward set only:
  `PLACED -> ACCEPTED`, `ACCEPTED -> PREPARING`,
  `PREPARING -> OUT_FOR_DELIVERY`, `OUT_FOR_DELIVERY -> DELIVERED`.
  Cancellation remains a customer/restaurant action and is not simulated here.
  Anything else (same status, skipping steps, reverse, terminal orders) is
  rejected with `422`.
- One request executes exactly one transition. In a transaction:
  `UPDATE orders SET status = $to WHERE id = $orderId AND status = $from RETURNING id, status`.
  This expected-status predicate is the optimistic concurrency check: zero rows
  means the order does not exist or its current status no longer matches
  `from_status`; return `404` for missing or a generic `409 STALE_ORDER_STATUS`
  without leaking other users' data. The existing `orders_guard_status` trigger
  is the final legality check and the `(order_id, to_status)` unique index
  prevents duplicate history rows.
- In the same transaction insert `order_status_history` with `order_id`,
  `from_status`, `to_status`, `changed_by = 'system'` (always `system`, never
  `customer`/`restaurant`) and a fixed note such as `simulator`. Any error rolls
  back both rows. No order money, items, confirmations or carts are modified.
- Status is always read/updated through this single statement; no read-modify-
  write loop and no batch transitions from one request.

### 5.4 No uncontrolled timers

- The simulator has no `setInterval`, `setTimeout` progression, background
  workers, cron jobs or in-memory queues. Orders advance only when an explicit
  authenticated request is made.
- Demo/test scripts (outside the server process) may call the endpoint in a
  loop with explicit waits, but the server never auto-advances state on its own.
- Tests cover: disabled by default (route absent/404 and no MCP tool); production
  requires both flags; dedicated auth rejects customer tokens; illegal/skip/
  reverse transitions rejected; concurrent requests with the same expected
  status result in exactly one success; history rows use `changed_by='system'`;
  no timers/background progression exists.

## 6. Proposed migration `0002` (not created)

`0000` and `0001` must remain byte-for-byte unchanged. During Milestone 2, after
approval, add one Drizzle-generated-plus-custom-SQL migration
`drizzle/0002_*.sql` with matching Drizzle schema updates and tests. Proposed
contents:

1. **Password credential column (if password auth is in Milestone 2).**
   `users.password_hash text NULL` with a bounded-format check (for example
   `scrypt$v=1$...` shape/length) so pre-existing users remain valid; application
   requires a hash at password login.

2. **Confirmation snapshot hash.**
   `order_confirmations.snapshot_hash varchar(64)` with
   `~ '^[0-9a-f]{64}$'`; backfill only if rows exist, then `NOT NULL`. Extend
   `twiggy_guard_order_confirmation` so `snapshot_hash` is immutable alongside
   the other snapshot fields.

3. **Immutable approval records.**
   New table `order_confirmation_approvals` (or equivalent) with `id uuid` PK,
   `confirmation_id uuid` FK to `order_confirmations` `ON DELETE CASCADE`,
   `user_id uuid` FK to `users`, `kind text` checked in
   `('NORMAL','HIGH_VALUE')`, `snapshot_hash varchar(64)` hex check,
   `created_at timestamptz default now()`, unique
   `(confirmation_id, kind)`. A trigger enforces:
   - inserts only for an existing, owned confirmation that is unconsumed,
     unexpired by `clock_timestamp()`, with `snapshot_hash` equal to that
     confirmation's stored hash;
   - `HIGH_VALUE` inserts only when the confirmation's snapshot
     `total_paise > 200000` (integer paise);
   - approval rows are append-only (no update; delete only through parent
     cascade, similar to `order_status_history_guard`).
   Checkout always requires `NORMAL` and conditionally `HIGH_VALUE` as above.

4. **Cart item lock/lifecycle trigger.**
   Replace/extend `twiggy_guard_cart_item_restaurant` with a
   `BEFORE INSERT OR UPDATE OR DELETE` trigger on `cart_items` that selects the
   parent `carts` row `FOR UPDATE`, requires `status = 'ACTIVE'`, and keeps the
   existing same-restaurant check. Firing on all updates (including quantity)
   and deletes prevents writes to converted/abandoned carts and serializes item
   changes with checkout's cart lock. Existing `cart_items_bump_cart_version`
   remains for version bumping.

5. **Profile hardening and confirmation invalidation.**
   Constrain `user_profiles.allergens` elements to non-blank bounded strings and
   limit array cardinality (for example <= 32) while keeping free-form values;
   add sensible length checks for address/city if missing. Add an `AFTER UPDATE`
   trigger on `user_profiles` that deletes unconsumed
   `order_confirmations` (and cascaded approvals) for the user when
   `dietary_preference`, `allergens`, `delivery_address` or `city` changes.
   Consumed confirmations and orders are untouched.

6. **Order item consistency (optional but recommended).**
   A trigger on `order_items` insert checking that a non-null `dish_id` belongs
   to the parent order's `restaurant_id`; and optionally a deferred constraint
   trigger at commit checking `orders.subtotal = sum(order_items.unit_price *
   quantity)` and `total = subtotal + delivery_fee`. The service transaction
   computes these in integer paise; the constraint protects against future code
   paths skipping the service.

7. **Operational indexes (optional).**
   Partial index on `order_confirmations` unconsumed/unexpired rows for cleanup
   jobs; no new tables are otherwise required beyond approval records.

No migration is created, and no schema file is changed, in Stage 1.5.

## 7. Open decisions and remaining risks

- Confirm scrypt cost parameters by benchmarking the deployment CPU and memory
  limit; confirm whether an older policy set must remain accepted.
- Confirm whether password authentication is in Milestone 2 scope at all; the
  `password_hash` column is only proposed if it is.
- Confirm the business timezone(s) for `open_hours` checks; v1 restaurants are
  Indian cities and `Asia/Kolkata` is the working assumption.
- Confirm REST paths/status codes and whether approval credentials should be
  separate scoped tokens from general customer bearer tokens. Bearer approval
  is protocol separation only, not proof of human presence.
- Approval immutability and confirmation invalidation rely on the proposed
  `0002` triggers; until then, checkout's fresh locked reads and snapshot
  comparison must remain the authoritative fallback.
- Error mapping should be reviewed so missing/foreign/expired/stale
  confirmations do not leak other users' object existence.
- The simulator must never be compiled into a public MCP surface; startup
  configuration tests and deployment review are required before any production
  opt-in.
