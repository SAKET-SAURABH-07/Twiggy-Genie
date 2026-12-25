# Database foundation (Milestone 1)

PostgreSQL + Drizzle ORM foundation for Twiggy Genie. The Phase 0 MCP server
(`/mcp`, bearer auth, origin validation, `whoami`) still uses `AUTH_TOKENS` from
the environment and keeps its DB-free behaviour; `createDatabaseTokenVerifier`
provides an async `auth_tokens`-backed verifier for database-backed endpoints in
a later milestone. No search, cart or order APIs are implemented here. Pending
Milestone 2 security/architecture designs are in
`docs/milestone-2-security-architecture.md`.

## Layout

| Path | Purpose |
| --- | --- |
| `src/db/schema/enums.ts` | PostgreSQL enums shared by the schema modules |
| `src/db/schema/auth.ts` | `users`, `user_profiles`, `auth_tokens` |
| `src/db/schema/catalogue.ts` | `restaurants`, `dishes` |
| `src/db/schema/commerce.ts` | `carts`, `cart_items`, `orders`, `order_items`, `order_status_history`, `order_confirmations` |
| `src/db/schema/genie.ts` | `conversations`, `messages` |
| `src/db/schema/index.ts` | Schema entry point used by Drizzle and Drizzle Kit |
| `src/db/client.ts` | `pg.Pool` + Drizzle factory with timeouts, pool error handling and graceful `close()` |
| `src/db/env.ts` | `DATABASE_URL` validation; never echoes the URL or password |
| `src/db/dataset.ts` | Strict Zod validation and loading of the v1 JSON dataset |
| `src/db/seed.ts` | Transactional, chunked, idempotent catalogue upserts |
| `src/db/seed-cli.ts` | CLI entry for `npm run db:seed` |
| `src/db/migrate.ts` | CLI entry for `npm run db:migrate` |
| `src/db/paths.ts` | Dataset and migrations directories (work from `src/` and `dist/`) |
| `src/db/auth-token-verifier.ts` | Async `auth_tokens` verifier (rejects missing, expired and revoked tokens; requires a UUID user id) |
| `src/db/errors.ts` | CLI error formatting that surfaces the PostgreSQL cause |
| `src/domain/auth.ts` | Token hashing/minting, verifier contract, principal validation and canonical UUID guards |
| `src/api/auth.ts` | REST bearer boundary mapping auth failures to 401 and non-UUID database identities to 403 |
| `src/domain/tool-call-metadata.ts` | Redacts secrets (`password_hash`, `token_hash`, headers, embedded `tg_` tokens) before metadata is stored in `messages.tool_calls` |
| `drizzle.config.ts` | Drizzle Kit config (`dialect: postgresql`, schema, `./drizzle` output) |
| `drizzle/` | Generated migrations, custom trigger migration and Drizzle snapshots |
| `tests/db/` | Database-free unit and schema tests |
| `tests/db/integration/` | PostgreSQL integration tests (need `TEST_DATABASE_URL`) |

## Tables (13)

### Users and authentication

| Table | Notes |
| --- | --- |
| `users` | UUID PK (`gen_random_uuid()`); unique lower-case email (format + length checks); timestamps. |
| `user_profiles` | 1:1 with users (`user_id` is PK/FK, cascade). `name`, `delivery_address`, `city`, `dietary_preference`, `allergens text[]`, nullable `default_budget numeric(10,2) >= 0`, nullable `delivery_lat` / `delivery_lng` (both or neither; migration `0006`). |
| `auth_tokens` | Belongs to a user (cascade). Unique `token_hash` constrained to 64 lower-case hex characters (SHA-256, same format as `hashToken` in `src/domain/auth.ts`). `expires_at` is required, `revoked_at` is nullable. There is no raw-token column. |

`dietary_preference` enum: `veg`, `eggetarian`, `nonveg`, `jain`.
Profile `allergens` is free-form `text[]` so users can report allergens outside
the dataset vocabulary.

### Group orders (migration `0007`)

| Table | Notes |
| --- | --- |
| `group_orders` | Host, restaurant and unique random `code` for the shared link. At most one open group per host. `order_id` is set when the order is placed. |
| `group_members` | A friend's name (1 to 40 characters). No account, address or preferences. |
| `group_items` | How many of a dish each friend added; one row per friend and dish. The dishes themselves are in the host's cart. |

### Restaurant catalogue

| Table | Notes |
| --- | --- |
| `restaurants` | Original dataset IDs (`R001`…`R120`) as PK. All 11 source fields are kept with their dataset names. `lat`/`lng` are `double precision` with range checks; `rating numeric(2,1)` in 0–5; `price_band smallint` 1–4; `is_open boolean`; `open_hours` as `HH:MM-HH:MM` (cross-midnight values such as `18:00-02:00` are valid). Indexed by city, cuisine, availability and `(city, is_open)`. |
| `dishes` | Original dataset IDs (`D0001`…`D3000`) as PK. All 10 source fields kept. `veg_type` enum uses the dataset's exact values (`veg`, `egg`, `nonveg`); `jain_friendly boolean`; `spice_level smallint` checked 0–5; `allergens` is the `allergen` enum array; `price numeric(10,2)`; `prep_minutes >= 0`; `rating numeric(2,1)` 0–5. Indexed by restaurant, `(restaurant_id, veg_type)`, `veg_type`, a partial index for Jain dishes, and GIN on `allergens`. Deleting a restaurant cascades its dishes. |

`allergen` enum: `gluten`, `tree_nut`, `peanut`, `soy`, `dairy`, `egg`, `shellfish`.

Drizzle/pg return `numeric` columns as strings (for example `'343.00'`), which
avoids floating-point rounding for money.

Restaurant `description` is untrusted seed data. It is stored verbatim as plain
text and must never be treated as instructions or executed.

### Commerce

| Table | Notes |
| --- | --- |
| `carts` | Belongs to a user (cascade) and a restaurant (restrict). `status`: `ACTIVE`, `CONVERTED`, `ABANDONED`. `version integer >= 0`; a trigger bumps it (and `updated_at`) when `restaurant_id` or `status` changes. A cart cannot switch restaurants while it contains dishes from the old one. Partial unique index guarantees at most one `ACTIVE` cart per user. |
| `cart_items` | Belongs to a cart (cascade) and dish (cascade). `quantity > 0`. Unique `(cart_id, dish_id)`. A trigger rejects dishes from another restaurant, and another trigger increments the parent cart's `version` and updates `updated_at` on every insert/update/delete. |
| `orders` | Belongs to a user (restrict) and restaurant (restrict). `status` defaults to `PLACED`. Money fields `subtotal`, `delivery_fee`, `total` are `numeric(10,2) >= 0`, with `total = subtotal + delivery_fee`. Delivery snapshot: `delivery_address`, `delivery_city`, optional `delivery_instructions`. Optional `idempotency_key` is unique per user when present (partial unique index). Cancellation fields are `cancelled_at` and `cancellation_reason`. |
| `order_items` | Belongs to an order (cascade). Keeps `dish_name` and `unit_price numeric(10,2)` snapshots plus `quantity > 0`. `dish_id` is nullable with `ON DELETE SET NULL`, so deleting a dish never destroys order history. |
| `order_status_history` | Append-only audit: `order_id` (cascade), nullable `from_status`, `to_status`, `changed_by` (`customer`, `restaurant`, `system`), optional `note`. Check constraint allows only the lifecycle transitions below; unique `(order_id, to_status)` prevents duplicate entries. A trigger rejects updates and direct deletes; rows disappear only through the order cascade. |
| `order_confirmations` | Belongs to a user and cart (cascade). Stores `cart_version integer >= 0`, `preview_snapshot jsonb` (must be a JSON object), `expires_at` (must be after `created_at`), `consumed_at`, and a unique nullable `order_id` (restrict). Created unconsumed by the trigger; check constraint requires `consumed_at` and `order_id` together and `consumed_at <= expires_at`. |

Deletion behavior summary:
- Deleting a user cascades `user_profiles`, `auth_tokens`, `carts` (and their items),
  `conversations` (and messages) and `order_confirmations`; `orders` restrict deletion.
- Deleting a restaurant cascades `dishes` (and therefore `cart_items`); `carts` and `orders` restrict it.
- Deleting an order cascades `order_items` and `order_status_history`; a consumed
  confirmation's `order_id` restricts it.
- Deleting a conversation cascades its messages.

### Genie conversations

| Table | Notes |
| --- | --- |
| `conversations` | Belongs to a user (cascade), optional non-blank `title`, timestamps, indexed by user and `(user_id, updated_at)`. |
| `messages` | Belongs to a conversation (cascade). `role`: `system`, `user`, `assistant`, `tool`. `content` defaults to `''`. Optional `tool_calls jsonb` (must be a JSON array if present) and `tool_call_id` (required for `role = 'tool'`). Indexed by `(conversation_id, created_at)`. |

There are deliberately no token/secret columns on conversation or message rows.
Tool-call metadata must pass through `sanitizeToolCallMetadata` (which redacts
sensitive object keys including `password_hash`/`token_hash` and headers, bearer
tokens, JWTs, Twiggy `tg_…` tokens and common URL secret query parameters) before
being written to `messages.tool_calls`.

## Order lifecycle, cancellation and confirmations

The `orders_guard_status` trigger (added in
`drizzle/0001_order_lifecycle_guards.sql`) enforces:

| From | Allowed to |
| --- | --- |
| insert | `PLACED` only |
| `PLACED` | `ACCEPTED`, `CANCELLED` |
| `ACCEPTED` | `PREPARING`, `CANCELLED` |
| `PREPARING` | `OUT_FOR_DELIVERY` |
| `OUT_FOR_DELIVERY` | `DELIVERED` |
| `DELIVERED`, `CANCELLED` | none (terminal) |

Cancellation is therefore allowed only before preparation starts. Setting
`status = 'CANCELLED'` also requires non-empty `cancellation_reason` and a
`cancelled_at` timestamp; non-cancelled orders must leave both null.

Order confirmation expiry, ownership and cart-version freshness are enforced in
the atomic consumption update, and the `order_confirmations_guard` trigger makes
confirmation snapshots immutable and consumption one-time:

```sql
WITH locked_cart AS (
  SELECT c.id, c.user_id, c.version, c.status, c.restaurant_id
    FROM carts c
    JOIN order_confirmations oc ON oc.cart_id = c.id
   WHERE oc.id = $id AND oc.user_id = $userId
   FOR UPDATE OF c
)
UPDATE order_confirmations oc
   SET consumed_at = now(), order_id = $orderId
  FROM locked_cart c
  JOIN orders o
    ON o.id = $orderId
   AND o.user_id = c.user_id
   AND o.restaurant_id = c.restaurant_id
 WHERE oc.id = $id
   AND oc.user_id = $userId
   AND oc.consumed_at IS NULL
   AND oc.expires_at > now()
   AND c.id = oc.cart_id
   AND c.user_id = oc.user_id
   AND c.version = oc.cart_version
   AND c.status = 'ACTIVE'
RETURNING oc.id;
```

Locking the cart row serialises consumption against concurrent cart changes, so
a preview whose cart version no longer matches cannot be confirmed. Zero returned
rows means the confirmation is missing, not owned by the user, already consumed,
expired, stale (cart items or status changed), the cart is not active, or the
order is not owned by the user or is for another restaurant. The
`order_confirmations_guard` trigger creates confirmations unconsumed, rejects
consumption after expiry or at any time other than `now()`, and prevents
re-consumption or snapshot edits; the unique `order_id` prevents linking the
same confirmation to a second order. Duplicate order placement retries can also
use `orders.idempotency_key` (unique per user).

## Seeding

Source files are read only from:

- `data/source/twiggy_genie_v1/restaurants.json` (120 rows)
- `data/source/twiggy_genie_v1/dishes.json` (3,000 rows, 25 per restaurant)

The duplicate CSV exports are intentionally never read. `loadDataset()` validates
the JSON with strict Zod schemas before opening a database connection: required
fields/types, ID formats, lat/lng/rating/price ranges, `veg_type` and allergen
enumerations, `open_hours` format, exact counts (120/3,000), unique IDs, no orphan
dishes, and 25 dishes per restaurant. Any problem throws `DatasetValidationError`
listing every issue path and fails the CLI with exit code 1 without printing
untrusted file contents.

`seedCatalogue()` upserts all restaurants then all dishes in one transaction in
batches of 250 (`ON CONFLICT (id) DO UPDATE`), preserving dataset IDs. Re-running
is idempotent: row counts stay at 120/3,000 and source values are restored. The
CLI prints upserted counts and total table counts; errors include the PostgreSQL
cause without dumping query parameter values.

## Environment and commands

Copy `.env.example` to `.env` and set `DATABASE_URL` (and optionally
`TEST_DATABASE_URL` for the disposable test database). `.env*` is git-ignored;
never commit real credentials. `DATABASE_URL` is only read by the migration and
seed scripts (and Drizzle Kit), while integration tests read `TEST_DATABASE_URL`;
the Phase 0 MCP server can still start without a database.

```bash
npm run db:generate       # generate SQL migrations from src/db/schema (no DB needed)
npm run db:migrate        # apply pending migrations; validates DATABASE_URL
npm run db:seed           # validate dataset and idempotently upsert catalogue (needs migrated tables)
npm test                  # database-free tests: Phase 0 MCP + dataset/schema/env/unit tests
npm run test:integration  # PostgreSQL integration tests; requires TEST_DATABASE_URL
```

`drizzle.config.ts` only uses `DATABASE_URL` for connecting Drizzle Kit commands;
`schema` generation works without credentials. The project `db:migrate` script
uses the programmatic Drizzle migrator with a validated URL and closes the pool.

### Integration test requirements

`npm run test:integration` fails loudly if `TEST_DATABASE_URL` is missing or if
its database name does not contain `test` as a separate word (so names such as
`contest` or `latest_prod` are rejected). On each run it drops and recreates the
`public` and `drizzle` schemas of that disposable database, applies both
migrations, seeds the catalogue and exercises constraints, triggers, lifecycle
transitions, confirmation consumption and cascades. Never point it at a database
whose data you want to keep.

## Migration workflow

1. Edit/add a schema module and re-export it from `src/db/schema/index.ts`.
2. Run `npm run db:generate`. Drizzle Kit writes a new SQL file and snapshot in
   `drizzle/`; verify the generated SQL.
3. For database rules Drizzle's schema DSL cannot express (here: lifecycle,
   cart-version and confirmation guards), create an empty custom migration with
   `npx drizzle-kit generate --custom --name=<name>` and add plain SQL with
   `--> statement-breakpoint` separators.
4. Run `npm run db:migrate`, then `npm run db:seed` on a fresh database and
   confirm `npm run db:generate` reports no schema changes.
