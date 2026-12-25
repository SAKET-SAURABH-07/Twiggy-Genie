import { notifyOrderPlaced, notifyUser } from './live-events.ts'
import { and, desc, eq, inArray, isNull, sql } from 'drizzle-orm'
import type { Database } from '../db/client.ts'
import {
  cartItems,
  carts,
  dishes,
  orderConfirmationApprovals,
  groupOrders,
  orderConfirmations,
  orderItems,
  orderStatusHistory,
  orders,
  restaurants,
  userProfiles,
} from '../db/schema/index.ts'
import { isUuid } from './auth.ts'
import { deliveryOriginFor } from './catalogue-service.ts'
import { estimateTravel, type TravelBasis } from './delivery-eta.ts'
import { conflict, isUniqueViolation, notFound, unprocessable } from './errors.ts'
import {
  isDishAllowedByDiet,
  isDishSafeByAllergens,
  normalizeCity,
  normalizeSupportedAllergens,
  resolveRestrictions,
  type DietaryPreference,
  type Restrictions,
} from './guardrails.ts'
import {
  assertAllergyNamed, assertDishFits, assertOrderable, restrictionNotice, rulesFor,
  type ChatRestrictions, type RequestedRules, type RestrictionNotice,
} from './chat-restrictions.ts'
import { DELIVERY_FEE_PAISE, displayRupees, formatPaise, isHighValue, parseMoneyToPaise } from './money.ts'
import { isRestaurantOrderable, isWithinOpenHours } from './opening-hours.ts'
import { canonicalJson, hashSnapshot, newConfirmationId, sha256Hex } from './snapshot.ts'

export const CONFIRMATION_TTL_MS = 10 * 60 * 1000
/** v2: travel time comes from restaurant-to-customer distance instead of a fixed constant. */
export const PREVIEW_SCHEMA_VERSION = 2
const MAX_ETA_MINUTES = 240
export const SIMULATOR_NOTE_PREFIX = '[SIMULATOR]'
const CLIENT_ASSERTION_NOTE_PREFIX = '[MCP CLIENT ASSERTION]'

function toDbDate(value: unknown): Date {
  if (value instanceof Date) return value
  if (typeof value === 'string' || typeof value === 'number') {
    const parsed = new Date(value)
    if (!Number.isNaN(parsed.getTime())) return parsed
  }
  return new Date()
}

export type SnapshotItem = {
  dish_id: string
  name: string
  unit_price_paise: number
  quantity: number
  line_total_paise: number
  veg_type: string
  jain_friendly: boolean
  allergens: string[]
}

export type OrderSnapshot = {
  schema_version: number
  confirmation_id: string
  user_id: string
  cart_id: string
  cart_version: number
  restaurant: {
    id: string
    name: string
    city: string
    open_hours: string
    is_open: boolean
    open_now: boolean
    eta_minutes: number
    prep_minutes: number
    travel_minutes: number
    distance_km: number
    eta_is_estimate: true
    travel_basis: TravelBasis
  }
  items: SnapshotItem[]
  restrictions: {
    diet: string
    allergens: string[]
  }
  /** Rules the caller sent with this preview. Present only when it sent some, and checked again at placement. */
  request_restrictions?: { diet: string | null; allergens: string[] }
  delivery_address: string
  delivery_city: string
  subtotal_paise: number
  delivery_fee_paise: number
  total_paise: number
  high_value_acknowledgement_required: boolean
}

export type PreviewDto = {
  id: string
  confirmationId: string
  snapshotHash: string
  snapshot_hash: string
  snapshot: OrderSnapshot
  expiresAt: string
  expiresInSeconds: number
  highValue: boolean
  high_value_acknowledgement_required: boolean
  requiresApproval: true
  /** Snake_case alias for MCP clients that follow the brief's `confirmation_id` wording. */
  confirmation_id: string
  subtotalPaise: number
  deliveryFeePaise: number
  totalPaise: number
  subtotal: string
  deliveryFee: string
  total: string
  /** Present only when something the customer said cannot be checked. */
  restrictionNotice?: RestrictionNotice
  /** Every rule this preview was checked against: saved, said in chat and sent with the request. */
  restrictionsApplied?: { diet: string; allergens: string[] }
}

export type OrderDto = {
  id: string
  userId: string
  restaurantId: string
  restaurantName: string
  restaurantCuisine: string
  status: string
  /** True only while the business rules still allow the customer to cancel. */
  canCancel: boolean
  /** Prep + travel estimate the customer approved; null for orders placed before it was stored. */
  etaMinutes: number | null
  /** createdAt + etaMinutes. An estimate, not live courier tracking. */
  estimatedDeliveryAt: string | null
  subtotal: string
  deliveryFee: string
  total: string
  subtotalPaise: number
  deliveryFeePaise: number
  totalPaise: number
  deliveryAddress: string
  deliveryCity: string
  deliveryInstructions: string | null
  idempotencyKey: string | null
  createdAt: string
  updatedAt: string
  cancelledAt: string | null
  cancellationReason: string | null
  items: Array<{
    id: string
    dishId: string | null
    dishName: string
    /** From the current catalogue; null if the dish was since removed. */
    vegType: string | null
    unitPrice: string
    unitPricePaise: number
    quantity: number
    lineTotalPaise: number
  }>
}

type ProfileRow = typeof userProfiles.$inferSelect
type RestaurantRow = typeof restaurants.$inferSelect
type DishRow = typeof dishes.$inferSelect
type CartRow = typeof carts.$inferSelect

function buildSnapshot(params: {
  confirmationId: string
  userId: string
  cart: CartRow
  restaurant: RestaurantRow
  itemRows: Array<{ dish: DishRow; quantity: number }>
  profile: ProfileRow
  restrictions: Restrictions
  requested?: OrderSnapshot['request_restrictions']
  now: Date
}): { snapshot: OrderSnapshot; subtotalPaise: number; deliveryFeePaise: number; totalPaise: number; highValue: boolean } {
  const { confirmationId, userId, cart, restaurant, itemRows, profile, restrictions, requested, now } = params
  const items: SnapshotItem[] = []
  let subtotalPaise = 0
  let maxPrepMinutes = 0
  for (const row of itemRows) {
    const unitPricePaise = parseMoneyToPaise(row.dish.price)
    if (!Number.isInteger(row.quantity) || row.quantity < 1) {
      throw unprocessable('INVALID_QUANTITY', 'Cart contains an invalid quantity.')
    }
    const lineTotalPaise = unitPricePaise * row.quantity
    if (!Number.isSafeInteger(lineTotalPaise)) {
      throw unprocessable('INVALID_QUANTITY', 'Cart total exceeds the supported range.')
    }
    subtotalPaise += lineTotalPaise
    maxPrepMinutes = Math.max(maxPrepMinutes, row.dish.prepMinutes)
    items.push({
      dish_id: row.dish.id,
      name: row.dish.name,
      unit_price_paise: unitPricePaise,
      quantity: row.quantity,
      line_total_paise: lineTotalPaise,
      veg_type: row.dish.vegType,
      jain_friendly: row.dish.jainFriendly,
      allergens: [...row.dish.allergens].sort(),
    })
  }
  items.sort((a, b) => a.dish_id.localeCompare(b.dish_id))
  const deliveryFeePaise = items.length > 0 ? DELIVERY_FEE_PAISE : 0
  const totalPaise = subtotalPaise + deliveryFeePaise
  const highValue = isHighValue(totalPaise)
  const openNow = isRestaurantOrderable({ isOpen: restaurant.isOpen, openHours: restaurant.openHours }, now)
  const { travelMinutes, distanceKm, travelBasis } = estimateTravel(restaurant, deliveryOriginFor(profile))
  const etaMinutes = Math.min(MAX_ETA_MINUTES, maxPrepMinutes + travelMinutes)
  const snapshot: OrderSnapshot = {
    schema_version: PREVIEW_SCHEMA_VERSION,
    confirmation_id: confirmationId,
    user_id: userId,
    cart_id: cart.id,
    cart_version: cart.version,
    restaurant: {
      id: restaurant.id,
      name: restaurant.name,
      city: restaurant.city,
      open_hours: restaurant.openHours,
      is_open: restaurant.isOpen,
      open_now: openNow,
      eta_minutes: etaMinutes,
      prep_minutes: maxPrepMinutes,
      travel_minutes: travelMinutes,
      distance_km: distanceKm,
      eta_is_estimate: true,
      travel_basis: travelBasis,
    },
    items,
    restrictions: {
      diet: restrictions.diet,
      allergens: [...restrictions.allergens].sort(),
    },
    ...(requested ? { request_restrictions: requested } : {}),
    delivery_address: profile.deliveryAddress,
    delivery_city: profile.city,
    subtotal_paise: subtotalPaise,
    delivery_fee_paise: deliveryFeePaise,
    total_paise: totalPaise,
    high_value_acknowledgement_required: highValue,
  }
  return { snapshot, subtotalPaise, deliveryFeePaise, totalPaise, highValue }
}

function toPreviewDto(
  confirmation: typeof orderConfirmations.$inferSelect,
  snapshot: OrderSnapshot,
  expiresAt: Date,
  now: Date,
): PreviewDto {
  const totalPaise = snapshot.total_paise
  return {
    id: confirmation.id,
    confirmationId: confirmation.id,
    snapshotHash: confirmation.snapshotHash ?? hashSnapshot(snapshot),
    snapshot_hash: confirmation.snapshotHash ?? hashSnapshot(snapshot),
    snapshot,
    expiresAt: expiresAt.toISOString(),
    expiresInSeconds: Math.max(0, Math.floor((expiresAt.getTime() - now.getTime()) / 1000)),
    highValue: snapshot.high_value_acknowledgement_required,
    high_value_acknowledgement_required: snapshot.high_value_acknowledgement_required,
    requiresApproval: true,
    confirmation_id: confirmation.id,
    subtotalPaise: snapshot.subtotal_paise,
    deliveryFeePaise: snapshot.delivery_fee_paise,
    totalPaise,
    subtotal: formatPaise(snapshot.subtotal_paise),
    deliveryFee: formatPaise(snapshot.delivery_fee_paise),
    total: formatPaise(totalPaise),
  }
}

function assertItemsEligible(
  itemRows: Array<{ dish: DishRow }>,
  restrictions: Restrictions,
): void {
  for (const { dish } of itemRows) {
    if (!isDishAllowedByDiet(dish, restrictions.diet as DietaryPreference)) {
      throw unprocessable('DIETARY_VIOLATION', 'A cart item is not compatible with the saved dietary preference.', {
        dishId: dish.id,
      })
    }
    if (!isDishSafeByAllergens(dish, restrictions.allergens)) {
      throw unprocessable('ALLERGEN_VIOLATION', 'A cart item conflicts with a saved allergen.', {
        dishId: dish.id,
      })
    }
  }
}

/**
 * The rules beyond the saved ones, read inside the caller's transaction after its locks, so an allergy
 * mentioned at any moment before an order is placed still stops it. They are not part of the snapshot:
 * a prepared order that is still safe stays valid.
 *
 * `unchecked` is what the customer has accepted that dishes cannot be checked for. It covers those exact
 * names and nothing else: a supported allergen, a diet or an unnamed allergy still stops the order.
 */
async function assertChatRules(
  db: Database, profile: ProfileRow, itemRows: Array<{ dish: DishRow }>, requested: RequestedRules | undefined, unchecked: readonly string[] | 'ask-later',
): Promise<{ chat: ChatRestrictions; restrictions: Restrictions }> {
  const { restrictions, chat } = await rulesFor(db, profile.userId, profile, requested)
  for (const { dish } of itemRows) assertDishFits(dish, restrictions, { dishId: dish.id })
  if (unchecked === 'ask-later' || chat.unsupported.every((word) => unchecked.includes(word))) assertAllergyNamed(chat)
  else assertOrderable(chat)
  return { chat, restrictions }
}

/** The rules a caller sent, in the form they are stored. Undefined when it sent none. */
function storedRequest(requested: RequestedRules | undefined): OrderSnapshot['request_restrictions'] {
  if (requested?.diet === undefined && requested?.allergens === undefined) return undefined
  return {
    diet: requested.diet === undefined || requested.diet === null ? null : String(requested.diet),
    allergens: requested.allergens === undefined ? [] : [...normalizeSupportedAllergens(requested.allergens)].sort(),
  }
}

/** Reads them back, for the check at placement or a renewed preview. */
export function requestedRulesOf(snapshot: Pick<OrderSnapshot, 'request_restrictions'>): RequestedRules | undefined {
  const stored = snapshot.request_restrictions
  return stored && { ...(stored.diet === null ? {} : { diet: stored.diet }), allergens: stored.allergens }
}

async function lockProfile(tx: unknown, userId: string): Promise<ProfileRow> {
  const executor = tx as Database
  const rows = await executor
    .select()
    .from(userProfiles)
    .where(eq(userProfiles.userId, userId))
    .for('share')
  const profile = rows[0]
  if (!profile) throw unprocessable('PROFILE_REQUIRED', 'A complete user profile is required.')
  return profile
}

export async function createPreview(
  db: Database,
  userId: string,
  options: {
    clock?: () => Date
    /** Rules sent with this request. They only tighten the others. */
    requested?: RequestedRules
    /** Set only by Genie, which asks about an allergy that cannot be checked before it places anything. */
    askAboutUncheckedLater?: boolean
  } = {},
): Promise<PreviewDto> {
  const clock = options.clock ?? (() => new Date())
  const now = clock()
  return await db.transaction(async (tx) => {
    const executor = tx as unknown as Database
    const profile = await lockProfile(tx, userId)
    const restrictions = resolveRestrictions({
      dietaryPreference: profile.dietaryPreference,
      allergens: profile.allergens,
    })

    const cartRows = await executor
      .select()
      .from(carts)
      .where(and(eq(carts.userId, userId), eq(carts.status, 'ACTIVE')))
      .for('update')
    const cart = cartRows[0]
    if (!cart) throw unprocessable('CART_EMPTY', 'The cart is empty.')

    const itemRows = await executor
      .select({ item: cartItems, dish: dishes })
      .from(cartItems)
      .innerJoin(dishes, eq(cartItems.dishId, dishes.id))
      .where(eq(cartItems.cartId, cart.id))
      .orderBy(dishes.id)
    if (itemRows.length === 0) throw unprocessable('CART_EMPTY', 'The cart is empty.')

    const restaurantRows = await executor
      .select()
      .from(restaurants)
      .where(eq(restaurants.id, cart.restaurantId))
      .limit(1)
    const restaurant = restaurantRows[0]
    if (!restaurant) throw notFound('RESTAURANT_NOT_FOUND', 'Restaurant not found.')
    if (!isRestaurantOrderable({ isOpen: restaurant.isOpen, openHours: restaurant.openHours }, now)) {
      throw unprocessable('RESTAURANT_CLOSED', 'This restaurant is currently closed and cannot accept orders.')
    }
    const profileCity = normalizeCity(profile.city)
    const restaurantCity = normalizeCity(restaurant.city)
    if (!profileCity || !restaurantCity || profileCity !== restaurantCity) {
      throw unprocessable('CITY_MISMATCH', 'This restaurant does not deliver to your saved city.')
    }

    const mapped = itemRows.map((row) => ({ dish: row.dish, quantity: row.item.quantity }))
    assertItemsEligible(mapped, restrictions)
    const { chat, restrictions: applied } = await assertChatRules(executor, profile, mapped, options.requested, options.askAboutUncheckedLater ? 'ask-later' : [])

    const confirmationId = newConfirmationId()
    const built = buildSnapshot({
      confirmationId,
      userId,
      cart,
      restaurant,
      itemRows: mapped,
      profile,
      restrictions,
      requested: storedRequest(options.requested),
      now,
    })
    const snapshotHash = hashSnapshot(built.snapshot)
    const expiresAt = new Date(now.getTime() + CONFIRMATION_TTL_MS)

    const inserted = await executor
      .insert(orderConfirmations)
      .values({
        id: confirmationId,
        userId,
        cartId: cart.id,
        cartVersion: cart.version,
        previewSnapshot: built.snapshot,
        snapshotHash,
        createdAt: now,
        expiresAt,
      })
      .returning()
    const confirmation = inserted[0]
    if (!confirmation) throw new Error('Confirmation insert returned no row')
    return {
      ...toPreviewDto(confirmation, built.snapshot, expiresAt, now),
      restrictionsApplied: { diet: applied.diet, allergens: [...applied.allergens].sort() },
      ...restrictionNotice(chat),
    }
  })
}

export type ApprovalKind = 'NORMAL' | 'HIGH_VALUE'

export async function approveConfirmation(
  db: Database,
  userId: string,
  confirmationId: string,
  kind: ApprovalKind,
  snapshotHash: string,
): Promise<{ confirmationId: string; kind: ApprovalKind; snapshotHash: string; approvedAt: string }> {
  if (!isUuid(confirmationId)) {
    throw notFound('CONFIRMATION_NOT_FOUND', 'Order confirmation not found.')
  }
  return await db.transaction(async (tx) => {
    const executor = tx as unknown as Database
    await executor.execute(sql`SET LOCAL lock_timeout = '5000ms'`)
    const confRows = await executor
      .select()
      .from(orderConfirmations)
      .where(and(eq(orderConfirmations.id, confirmationId), eq(orderConfirmations.userId, userId)))
      .for('update')
    const confirmation = confRows[0]
    // Unknown and foreign confirmations produce the same generic response.
    if (!confirmation) throw notFound('CONFIRMATION_NOT_FOUND', 'Order confirmation not found.')

    if (confirmation.consumedAt !== null || confirmation.orderId !== null) {
      throw conflict('CONFIRMATION_CONSUMED', 'This order confirmation was already used.')
    }

    const clockResult = await executor.execute(sql`SELECT clock_timestamp() AS now`)
    const clockRows = clockResult.rows as Array<{ now: unknown }>
    const dbNow = toDbDate(clockRows[0]?.now)
    if (!(confirmation.expiresAt.getTime() > dbNow.getTime())) {
      throw conflict('CONFIRMATION_EXPIRED', 'This order confirmation has expired. Create a new preview.')
    }

    if (confirmation.snapshotHash === null) {
      throw conflict('SNAPSHOT_HASH_MISMATCH', 'Approval does not match this order snapshot.')
    }
    if (snapshotHash !== confirmation.snapshotHash || hashSnapshot(confirmation.previewSnapshot) !== confirmation.snapshotHash) {
      throw conflict('SNAPSHOT_HASH_MISMATCH', 'Approval does not match this order snapshot.')
    }

    if (kind === 'HIGH_VALUE') {
      const snap = confirmation.previewSnapshot as Record<string, unknown>
      const totalPaise = snap?.['total_paise']
      if (
        typeof totalPaise !== 'number' ||
        !Number.isInteger(totalPaise) ||
        totalPaise <= 200000 ||
        snap?.['high_value_acknowledgement_required'] !== true
      ) {
        throw unprocessable(
          'HIGH_VALUE_NOT_REQUIRED',
          'High-value acknowledgement applies only to totals strictly above ₹2,000.',
        )
      }
    }

    try {
      const inserted = await executor
        .insert(orderConfirmationApprovals)
        .values({ confirmationId: confirmation.id, userId, kind, snapshotHash })
        .returning()
      const row = inserted[0]
      if (!row) throw new Error('Approval insert returned no row')
      return {
        confirmationId: row.confirmationId,
        kind: row.kind as ApprovalKind,
        snapshotHash: row.snapshotHash,
        approvedAt: row.createdAt.toISOString(),
      }
    } catch (error) {
      throw mapApprovalInsertError(error)
    }
  })
}

function mapApprovalInsertError(error: unknown): Error {
  let current: unknown = error
  while (current instanceof Error) {
    const code = (current as Error & { code?: unknown }).code
    if (code === '23505') {
      return conflict('ALREADY_APPROVED', 'This order confirmation already has that approval.')
    }
    if (code === '23514' || code === 'P0001') {
      return conflict('APPROVAL_REJECTED', 'The approval could not be recorded.')
    }
    current = (current as Error & { cause?: unknown }).cause
  }
  return error instanceof Error ? error : new Error('Approval failed')
}

type OrderRow = typeof orders.$inferSelect

export const CANCELLABLE_STATUSES: readonly string[] = ['PLACED', 'ACCEPTED']

/** Loads items and restaurant details for a set of orders in two queries, regardless of count. */
async function toOrderDtos(db: Database, rows: OrderRow[]): Promise<OrderDto[]> {
  if (rows.length === 0) return []
  const itemRows = await db
    .select({ item: orderItems, vegType: dishes.vegType })
    .from(orderItems)
    .leftJoin(dishes, eq(orderItems.dishId, dishes.id))
    .where(inArray(orderItems.orderId, rows.map((row) => row.id)))
    .orderBy(orderItems.createdAt, orderItems.id)
  const restaurantRows = await db
    .select({ id: restaurants.id, name: restaurants.name, cuisine: restaurants.cuisine })
    .from(restaurants)
    .where(inArray(restaurants.id, [...new Set(rows.map((row) => row.restaurantId))]))
  const restaurantById = new Map(restaurantRows.map((row) => [row.id, row]))
  const itemsByOrder = new Map<string, typeof itemRows>()
  for (const row of itemRows) {
    const list = itemsByOrder.get(row.item.orderId)
    if (list) list.push(row)
    else itemsByOrder.set(row.item.orderId, [row])
  }

  return rows.map((order) => ({
    id: order.id,
    userId: order.userId,
    restaurantId: order.restaurantId,
    restaurantName: restaurantById.get(order.restaurantId)?.name ?? order.restaurantId,
    restaurantCuisine: restaurantById.get(order.restaurantId)?.cuisine ?? '',
    status: order.status,
    canCancel: CANCELLABLE_STATUSES.includes(order.status),
    etaMinutes: order.etaMinutes,
    estimatedDeliveryAt:
      order.etaMinutes === null ? null : new Date(order.createdAt.getTime() + order.etaMinutes * 60_000).toISOString(),
    subtotal: order.subtotal,
    deliveryFee: order.deliveryFee,
    total: order.total,
    subtotalPaise: parseMoneyToPaise(order.subtotal),
    deliveryFeePaise: parseMoneyToPaise(order.deliveryFee),
    totalPaise: parseMoneyToPaise(order.total),
    deliveryAddress: order.deliveryAddress,
    deliveryCity: order.deliveryCity,
    deliveryInstructions: order.deliveryInstructions,
    idempotencyKey: order.idempotencyKey,
    createdAt: order.createdAt.toISOString(),
    updatedAt: order.updatedAt.toISOString(),
    cancelledAt: order.cancelledAt ? order.cancelledAt.toISOString() : null,
    cancellationReason: order.cancellationReason,
    items: (itemsByOrder.get(order.id) ?? []).map(({ item, vegType }) => {
      const unitPricePaise = parseMoneyToPaise(item.unitPrice)
      return {
        id: item.id,
        dishId: item.dishId,
        dishName: item.dishName,
        vegType,
        unitPrice: item.unitPrice,
        unitPricePaise,
        quantity: item.quantity,
        lineTotalPaise: unitPricePaise * item.quantity,
      }
    }),
  }))
}

async function toOrderDto(db: Database, order: OrderRow): Promise<OrderDto> {
  const [dto] = await toOrderDtos(db, [order])
  if (!dto) throw new Error('Order mapping returned no row')
  return dto
}

export type ConfirmationState = 'PENDING' | 'EXPIRED' | 'USED'

export type ConfirmationDto = PreviewDto & {
  state: ConfirmationState
  approvals: ApprovalKind[]
  orderId: string | null
}

/**
 * Reads one confirmation so a customer can review it in the app, including one prepared by an
 * external MCP client. Returns the stored snapshot; it never extends expiry or records consent.
 */
export async function getConfirmation(
  db: Database,
  userId: string,
  confirmationId: string,
  now: Date,
): Promise<ConfirmationDto> {
  if (!isUuid(confirmationId)) throw notFound('CONFIRMATION_NOT_FOUND', 'Order confirmation not found.')
  const [row] = await db
    .select()
    .from(orderConfirmations)
    .where(and(eq(orderConfirmations.id, confirmationId), eq(orderConfirmations.userId, userId)))
    .limit(1)
  if (!row) throw notFound('CONFIRMATION_NOT_FOUND', 'Order confirmation not found.')
  const approvalRows = await db
    .select({ kind: orderConfirmationApprovals.kind })
    .from(orderConfirmationApprovals)
    .where(eq(orderConfirmationApprovals.confirmationId, row.id))
  const state: ConfirmationState =
    row.orderId !== null ? 'USED' : row.expiresAt.getTime() > now.getTime() ? 'PENDING' : 'EXPIRED'
  return {
    ...toPreviewDto(row, row.previewSnapshot as OrderSnapshot, row.expiresAt, now),
    state,
    approvals: approvalRows.map((approval) => approval.kind as ApprovalKind),
    orderId: row.orderId,
  }
}

/**
 * What an MCP client says its user agreed to. It is an unverified claim: the server cannot see whether
 * anyone was asked. It is never stored as an approval row; those record only what arrived through the
 * app's approval route or a yes in Genie chat. Calling `place_order` is itself the claim to a normal yes.
 */
export type ClientAssertion = { highValue: boolean; overBudget: boolean }
export type MissingApproval = 'HIGH_VALUE' | 'OVER_BUDGET'

export type PlaceOrderInput = {
  deliveryInstructions?: string
  idempotencyKey?: string
  /** Clock for opening hours only. Expiry always uses PostgreSQL time. Defaults to PostgreSQL time. */
  clock?: () => Date
  /** Audit note for the first history row. Not used when the order relied on a client assertion. */
  auditNote?: string
  /** Set only by the MCP tool in `client` mode. REST and Genie never set it. */
  clientAssertion?: ClientAssertion
  /**
   * What the customer accepted, by a yes typed in Genie, that this order cannot be checked for. Set only by
   * chat-checkout.ts. REST and MCP have no field for it, so they always refuse such an order.
   */
  acknowledgedUnchecked?: readonly string[]
}

/**
 * Checks each approval an MCP order needs on its own: one flag never covers another. Throws naming
 * everything missing. Returns the history note when any claim was relied on, or null when the customer's
 * own approval rows already covered it all.
 */
function checkClientAssertion(
  asserted: ClientAssertion,
  order: { hasNormal: boolean; hasHighValue: boolean; highValue: boolean; totalPaise: number; budgetPaise: number | null },
): string | null {
  const overBudget = order.budgetPaise !== null && order.totalPaise > order.budgetPaise
  const missing: MissingApproval[] = []
  const reasons: string[] = []
  if (order.highValue && !order.hasHighValue && !asserted.highValue) {
    missing.push('HIGH_VALUE')
    reasons.push('above ₹2,000')
  }
  if (overBudget && !asserted.overBudget) {
    missing.push('OVER_BUDGET')
    reasons.push(`above the customer's usual budget of ${displayRupees(order.budgetPaise!)}`)
  }
  if (missing.length > 0) {
    throw conflict(
      missing[0] === 'HIGH_VALUE' ? 'HIGH_VALUE_APPROVAL_REQUIRED' : 'BUDGET_APPROVAL_REQUIRED',
      `Not placed. The total ${displayRupees(order.totalPaise)} is ${reasons.join(' and ')}.`,
      { missing },
    )
  }
  const normal = order.hasNormal ? 'customer_approved' : 'asserted'
  const high = !order.highValue ? 'not_required' : order.hasHighValue ? 'customer_approved' : 'asserted'
  const budget = overBudget ? 'asserted' : 'not_required'
  if (![normal, high, budget].includes('asserted')) return null
  return `${CLIENT_ASSERTION_NOTE_PREFIX} normal=${normal}; high_value=${high}; over_budget=${budget}; not verified as customer consent`
}

export async function placeOrder(
  db: Database,
  userId: string,
  confirmationId: string,
  input: PlaceOrderInput = {},
): Promise<OrderDto> {
  if (!isUuid(confirmationId)) {
    throw notFound('CONFIRMATION_NOT_FOUND', 'Order confirmation not found.')
  }
  const normalizedIdempotencyKey = input.idempotencyKey?.trim() || null
  if (normalizedIdempotencyKey !== null && normalizedIdempotencyKey.length > 255) {
    throw unprocessable('INVALID_IDEMPOTENCY_KEY', 'Idempotency key must be at most 255 characters.')
  }
  try {
    const placed = await db.transaction(async (tx) => {
      const executor = tx as unknown as Database
      await executor.execute(sql`SET LOCAL lock_timeout = '5000ms'`)
      await executor.execute(sql`SET LOCAL statement_timeout = '10000ms'`)

      // 1. Profile lock first: serializes with profile updates that invalidate confirmations.
      const profile = await lockProfile(tx, userId)
      const restrictions = resolveRestrictions({
        dietaryPreference: profile.dietaryPreference,
        allergens: profile.allergens,
      })

      // 2. Lock the cart referenced by the confirmation, then the confirmation row.
      await executor.execute(sql`
        SELECT c.id
          FROM carts c
          JOIN order_confirmations oc ON oc.cart_id = c.id
         WHERE oc.id = ${confirmationId}::uuid
           AND oc.user_id = ${userId}::uuid
         FOR UPDATE OF c
      `)
      const confRows = await executor
        .select()
        .from(orderConfirmations)
        .where(and(eq(orderConfirmations.id, confirmationId), eq(orderConfirmations.userId, userId)))
        .for('update')
      const confirmation = confRows[0]
      if (!confirmation) throw notFound('CONFIRMATION_NOT_FOUND', 'Order confirmation not found.')

      // Safe retry: the same key for the same confirmation returns the order it already created.
      // Checked after the confirmation lock, so a concurrent first attempt has finished by now.
      if (normalizedIdempotencyKey !== null) {
        const [existing] = await executor
          .select()
          .from(orders)
          .where(and(eq(orders.userId, userId), eq(orders.idempotencyKey, normalizedIdempotencyKey)))
          .limit(1)
        if (existing) {
          if (existing.id === confirmation.orderId) return await toOrderDto(executor, existing)
          throw conflict('IDEMPOTENCY_KEY_CONFLICT', 'This idempotency key was already used for a different order.')
        }
      }

      // 3. Expiry check after all locks, using PostgreSQL wall-clock time.
      const clockResult = await executor.execute(sql`SELECT clock_timestamp() AS now`)
      const dbNow = toDbDate((clockResult.rows as Array<{ now: unknown }>)[0]?.now)
      // "Already used" wins over "expired": the customer needs to know the order exists.
      if (confirmation.consumedAt !== null || confirmation.orderId !== null) {
        throw conflict('CONFIRMATION_ALREADY_CONSUMED', 'This order confirmation was already used.', {
          orderId: confirmation.orderId,
        })
      }
      if (!(confirmation.expiresAt.getTime() > dbNow.getTime())) {
        throw conflict('CONFIRMATION_EXPIRED', 'This order confirmation has expired. Create a new preview.')
      }
      const openingClock = input.clock?.() ?? dbNow

      const cartRows = await executor.select().from(carts).where(eq(carts.id, confirmation.cartId)).limit(1)
      const cart = cartRows[0]
      if (!cart || cart.userId !== userId) {
        throw conflict('CART_CHANGED', 'The cart changed after the preview. Create a new preview.')
      }
      if (cart.status !== 'ACTIVE') {
        throw conflict('CART_NOT_ACTIVE', 'The cart is no longer active. Create a new preview.')
      }
      if (cart.version !== confirmation.cartVersion) {
        throw conflict('CART_CHANGED', 'The cart changed after the preview. Create a new preview.')
      }

      // 4. Fresh reads under the locks.
      const itemRows = await executor
        .select({ item: cartItems, dish: dishes })
        .from(cartItems)
        .innerJoin(dishes, eq(cartItems.dishId, dishes.id))
        .where(eq(cartItems.cartId, cart.id))
        .orderBy(dishes.id)
      if (itemRows.length === 0) {
        throw conflict('CART_CHANGED', 'The cart is empty. Create a new preview.')
      }

      const restaurantRows = await executor
        .select()
        .from(restaurants)
        .where(eq(restaurants.id, cart.restaurantId))
        .limit(1)
      const restaurant = restaurantRows[0]
      if (!restaurant) throw notFound('RESTAURANT_NOT_FOUND', 'Restaurant not found.')
      if (!isRestaurantOrderable({ isOpen: restaurant.isOpen, openHours: restaurant.openHours }, openingClock)) {
        throw conflict('RESTAURANT_CLOSED', 'This restaurant is closed. Create a new preview when it is open.')
      }
      const profileCity = normalizeCity(profile.city)
      const restaurantCity = normalizeCity(restaurant.city)
      if (!profileCity || !restaurantCity || profileCity !== restaurantCity) {
        throw unprocessable('CITY_MISMATCH', 'This restaurant does not deliver to your saved city.')
      }

      const mapped = itemRows.map((row) => ({ dish: row.dish, quantity: row.item.quantity }))
      for (const { dish } of mapped) {
        if (!isDishAllowedByDiet(dish, restrictions.diet as DietaryPreference)) {
          throw unprocessable('DIETARY_VIOLATION', 'A cart item is not compatible with the saved dietary preference.', {
            dishId: dish.id,
          })
        }
        if (!isDishSafeByAllergens(dish, restrictions.allergens)) {
          throw unprocessable('ALLERGEN_VIOLATION', 'A cart item conflicts with a saved allergen.', {
            dishId: dish.id,
          })
        }
      }
      const previewed = confirmation.previewSnapshot as OrderSnapshot
      const { chat } = await assertChatRules(executor, profile, mapped, requestedRulesOf(previewed), input.acknowledgedUnchecked ?? [])

      // 5. Recompute the canonical snapshot from fresh data and compare it with the preview.
      const built = buildSnapshot({
        confirmationId: confirmation.id,
        userId,
        cart,
        restaurant,
        itemRows: mapped,
        profile,
        restrictions,
        requested: previewed.request_restrictions,
        now: openingClock,
      })
      const freshHash = hashSnapshot(built.snapshot)
      const previewHash = confirmation.snapshotHash
        ? hashSnapshot(confirmation.previewSnapshot)
        : null
      if (
        previewHash === null ||
        previewHash !== confirmation.snapshotHash ||
        freshHash !== confirmation.snapshotHash ||
        canonicalJson(built.snapshot) !== canonicalJson(confirmation.previewSnapshot)
      ) {
        throw conflict('SNAPSHOT_MISMATCH', 'The order preview no longer matches current data. Create a new preview.')
      }

      // 6. Approvals bound to the exact snapshot hash. NORMAL always; HIGH_VALUE iff > ₹2,000.
      //    An MCP client assertion can stand in for a missing row, but is recorded as a claim (step 7).
      const approvalRows = await executor
        .select()
        .from(orderConfirmationApprovals)
        .where(eq(orderConfirmationApprovals.confirmationId, confirmation.id))
      const validApprovals = approvalRows.filter(
        (approval) =>
          approval.userId === userId &&
          approval.snapshotHash === confirmation.snapshotHash &&
          approval.snapshotHash === freshHash,
      )
      const hasNormal = validApprovals.some((approval) => approval.kind === 'NORMAL')
      const hasHighValue = validApprovals.some((approval) => approval.kind === 'HIGH_VALUE')
      const highValue = isHighValue(built.totalPaise)
      let assertionNote: string | null = null
      if (input.clientAssertion) {
        assertionNote = checkClientAssertion(input.clientAssertion, {
          hasNormal, hasHighValue, highValue, totalPaise: built.totalPaise,
          budgetPaise: profile.defaultBudget === null ? null : parseMoneyToPaise(profile.defaultBudget),
        })
      } else if (!hasNormal) {
        throw conflict('APPROVAL_REQUIRED', 'This order confirmation has not been approved.')
      } else if (highValue && !hasHighValue) {
        throw conflict(
          'HIGH_VALUE_APPROVAL_REQUIRED',
          'Orders with a total above ₹2,000 require high-value acknowledgement.',
        )
      }

      // 7. Insert the order, item snapshots and initial history row.
      const insertedOrders = await executor
        .insert(orders)
        .values({
          userId,
          restaurantId: restaurant.id,
          status: 'PLACED',
          subtotal: formatPaise(built.subtotalPaise),
          deliveryFee: formatPaise(built.deliveryFeePaise),
          total: formatPaise(built.totalPaise),
          deliveryAddress: profile.deliveryAddress,
          deliveryCity: profile.city,
          deliveryInstructions: input.deliveryInstructions?.trim() || null,
          idempotencyKey: normalizedIdempotencyKey,
          etaMinutes: built.snapshot.restaurant.eta_minutes,
        })
        .returning()
      const order = insertedOrders[0]
      if (!order) throw new Error('Order insert returned no row')

      await executor
        .insert(orderItems)
        .values(
          mapped.map(({ dish, quantity }) => ({
            orderId: order.id,
            dishId: dish.id,
            dishName: dish.name,
            unitPrice: dish.price,
            quantity,
          })),
        )

      await executor.insert(orderStatusHistory).values({
        orderId: order.id,
        fromStatus: null,
        toStatus: 'PLACED',
        // A client's claim is not the customer's action, so it is never recorded as theirs.
        changedBy: assertionNote === null ? 'customer' : 'system',
        note: (assertionNote ?? input.auditNote ?? 'order placed') + (chat.unsupported.length > 0 ? `; acknowledged unchecked allergens: ${chat.unsupported.join(', ')}` : ''),
      })

      // 8. Single conditional consumption update bound to user, cart, version and expiry.
      const consumed = await executor
        .update(orderConfirmations)
        .set({ consumedAt: sql`now()` as unknown as Date, orderId: order.id })
        .where(
          and(
            eq(orderConfirmations.id, confirmation.id),
            eq(orderConfirmations.userId, userId),
            isNull(orderConfirmations.consumedAt),
            isNull(orderConfirmations.orderId),
            sql`${orderConfirmations.expiresAt} > now()`,
            eq(orderConfirmations.cartId, cart.id),
            eq(orderConfirmations.cartVersion, cart.version),
          ),
        )
        .returning({ id: orderConfirmations.id })
      if (consumed.length !== 1) {
        const finalNow = toDbDate((await executor.execute(sql`SELECT clock_timestamp() AS now`)).rows[0]?.['now'])
        if (!(confirmation.expiresAt.getTime() > finalNow.getTime())) {
          throw conflict('CONFIRMATION_EXPIRED', 'This order confirmation has expired. Create a new preview.')
        }
        throw conflict('CONFIRMATION_ALREADY_CONSUMED', 'This order confirmation was already used.')
      }

      // 9. Convert the cart as part of the same transaction.
      const converted = await executor
        .update(carts)
        .set({ status: 'CONVERTED', updatedAt: new Date() })
        .where(and(eq(carts.id, cart.id), eq(carts.userId, userId), eq(carts.status, 'ACTIVE')))
        .returning({ id: carts.id })
      if (converted.length !== 1) {
        throw conflict('CART_NOT_ACTIVE', 'The cart is no longer active. Create a new preview.')
      }

      // 10. A shared group link for this cart now shows friends the order instead of the menu.
      await executor
        .update(groupOrders)
        .set({ orderId: order.id, closedAt: new Date() })
        .where(and(eq(groupOrders.hostUserId, userId), eq(groupOrders.restaurantId, restaurant.id), isNull(groupOrders.closedAt)))

      return await toOrderDto(executor, order)
    })
    notifyUser(userId)
    notifyOrderPlaced()
    return placed
  } catch (error) {
    if (isUniqueViolation(error) && normalizedIdempotencyKey !== null) {
      throw conflict(
        'IDEMPOTENCY_KEY_CONFLICT',
        'An order with this idempotency key already exists for your account.',
      )
    }
    throw error
  }
}

export const MAX_LISTED_ORDERS = 100

export async function listOrders(db: Database, userId: string, limit = MAX_LISTED_ORDERS): Promise<OrderDto[]> {
  const rows = await db
    .select()
    .from(orders)
    .where(eq(orders.userId, userId))
    .orderBy(desc(orders.createdAt), desc(orders.id))
    .limit(limit)
  return await toOrderDtos(db, rows)
}

export async function getOrder(db: Database, userId: string, orderId: string): Promise<OrderDto> {
  if (!isUuid(orderId)) throw notFound('ORDER_NOT_FOUND', 'Order not found.')
  const [order] = await db
    .select()
    .from(orders)
    .where(and(eq(orders.id, orderId), eq(orders.userId, userId)))
    .limit(1)
  if (!order) throw notFound('ORDER_NOT_FOUND', 'Order not found.')
  return await toOrderDto(db, order)
}

export type OrderHistoryEntry = {
  fromStatus: string | null
  toStatus: string
  changedBy: string
  note: string | null
  /** True when the lifecycle simulator made this change rather than a real restaurant. */
  simulated: boolean
  createdAt: string
}

export async function getOrderTracking(
  db: Database,
  userId: string,
  orderId: string,
): Promise<{ order: OrderDto; history: OrderHistoryEntry[] }> {
  const order = await getOrder(db, userId, orderId)
  const history = await db
    .select()
    .from(orderStatusHistory)
    .where(eq(orderStatusHistory.orderId, orderId))
    .orderBy(orderStatusHistory.id)
  return {
    order,
    history: history.map((row) => ({
      fromStatus: row.fromStatus,
      toStatus: row.toStatus,
      changedBy: row.changedBy,
      note: row.note,
      simulated: row.note?.startsWith(SIMULATOR_NOTE_PREFIX) ?? false,
      createdAt: row.createdAt.toISOString(),
    })),
  }
}

export async function cancelOrder(
  db: Database,
  userId: string,
  orderId: string,
  reason: string,
): Promise<OrderDto> {
  if (!isUuid(orderId)) throw notFound('ORDER_NOT_FOUND', 'Order not found.')
  const trimmedReason = reason.trim()
  if (trimmedReason.length === 0) {
    throw unprocessable('INVALID_CANCELLATION_REASON', 'A cancellation reason is required.')
  }
  const cancelledOrder = await db.transaction(async (tx) => {
    const executor = tx as unknown as Database
    const rows = await executor
      .select()
      .from(orders)
      .where(and(eq(orders.id, orderId), eq(orders.userId, userId)))
      .for('update')
    const order = rows[0]
    if (!order) throw notFound('ORDER_NOT_FOUND', 'Order not found.')
    if (!CANCELLABLE_STATUSES.includes(order.status)) {
      throw conflict('ORDER_NOT_CANCELLABLE', 'This order can no longer be cancelled.')
    }
    const updated = await executor
      .update(orders)
      .set({
        status: 'CANCELLED',
        cancelledAt: new Date(),
        cancellationReason: trimmedReason,
        updatedAt: new Date(),
      })
      .where(and(eq(orders.id, orderId), eq(orders.userId, userId)))
      .returning()
    const cancelled = updated[0]
    if (!cancelled) throw notFound('ORDER_NOT_FOUND', 'Order not found.')
    await executor.insert(orderStatusHistory).values({
      orderId: order.id,
      fromStatus: order.status,
      toStatus: 'CANCELLED',
      changedBy: 'customer',
      note: trimmedReason,
    })
    return await toOrderDto(executor, cancelled)
  })
  notifyUser(userId)
  return cancelledOrder
}

/** Used by tests/diagnostics to verify the same hash algorithm without leaking internals. */
export { hashSnapshot, sha256Hex, parseMoneyToPaise, isWithinOpenHours }
