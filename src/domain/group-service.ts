import { randomBytes } from 'node:crypto'
import { and, asc, eq, isNull, sql } from 'drizzle-orm'
import type { Database } from '../db/client.ts'
import { cartItems, carts, groupItems, groupMembers, groupOrders, orders, restaurants, userProfiles } from '../db/schema/index.ts'
import { isUuid } from './auth.ts'
import { addItem, getCart, MAX_ITEM_QUANTITY, removeItem, updateItem, type CartDto } from './cart-service.ts'
import { getMenu, type DishDto } from './catalogue-service.ts'
import { AppError, conflict, notFound, unprocessable } from './errors.ts'
import { notifyUser } from './live-events.ts'
import { requireProfileRow } from './profile-service.ts'

export const MAX_GROUP_MEMBERS = 20
export const MAX_GUEST_QUANTITY = 10

type GroupRow = typeof groupOrders.$inferSelect
type Contribution = { memberId: string; name: string; dishId: string; quantity: number }

/** Who added what. `by: null` is the host. */
export type GroupLine = { dishId: string; by: string | null; quantity: number }

export type HostGroupDto = { code: string; restaurantId: string; members: string[]; lines: GroupLine[] }

export type GuestGroupDto = {
  hostName: string
  status: 'OPEN' | 'CLOSED' | 'ORDERED'
  orderStatus: string | null
  restaurant: { id: string; name: string; cuisine: string; city: string; isOrderable: boolean; openHours: string; isOpen: boolean }
  /** Only dishes the host's diet and allergens allow, saved or said in chat; the shared order follows them. */
  menu: DishDto[]
  hiddenDishes: number
  items: Array<{ dishId: string; name: string; vegType: string; quantity: number; lineTotalPaise: number; lines: GroupLine[] }>
  totalPaise: number
  members: string[]
  me: { name: string; quantities: Record<string, number> } | null
}

const groupNotFound = () => notFound('GROUP_NOT_FOUND', 'This group order link is not valid.')

async function openGroupOf(db: Database, hostUserId: string): Promise<GroupRow | undefined> {
  const [row] = await db
    .select()
    .from(groupOrders)
    .where(and(eq(groupOrders.hostUserId, hostUserId), isNull(groupOrders.closedAt)))
    .limit(1)
  return row
}

async function contributionsOf(db: Database, groupId: string): Promise<Contribution[]> {
  return await db
    .select({ memberId: groupItems.memberId, name: groupMembers.name, dishId: groupItems.dishId, quantity: groupItems.quantity })
    .from(groupItems)
    .innerJoin(groupMembers, eq(groupItems.memberId, groupMembers.id))
    .where(eq(groupItems.groupId, groupId))
    .orderBy(asc(groupMembers.createdAt), asc(groupItems.dishId))
}

const memberNames = async (db: Database, groupId: string) =>
  (await db.select({ name: groupMembers.name }).from(groupMembers).where(eq(groupMembers.groupId, groupId)).orderBy(asc(groupMembers.createdAt))).map((m) => m.name)

/**
 * Splits real cart quantities between friends and host. The cart is the truth: if the host has since
 * lowered a quantity, friends' shares shrink to fit rather than adding up to more than is ordered.
 */
export function splitLines(cart: Pick<CartDto, 'items'>, contributions: Contribution[]): GroupLine[] {
  return cart.items.flatMap((item) => {
    let left = item.quantity
    const lines: GroupLine[] = []
    for (const c of contributions.filter((entry) => entry.dishId === item.dishId)) {
      const quantity = Math.min(left, c.quantity)
      if (quantity > 0) lines.push({ dishId: item.dishId, by: c.name, quantity })
      left -= quantity
    }
    if (left > 0) lines.push({ dishId: item.dishId, by: null, quantity: left })
    return lines
  })
}

/** Opens a shared link for the cart's restaurant, or returns the one already open. */
export async function startGroup(db: Database, userId: string, restaurantId: string | undefined, clock: () => Date): Promise<HostGroupDto> {
  const cart = await getCart(db, userId, clock)
  const target = cart.restaurant?.id ?? restaurantId
  if (!target) throw unprocessable('RESTAURANT_REQUIRED', 'Choose a restaurant before inviting friends.')
  const existing = await openGroupOf(db, userId)
  if (existing?.restaurantId === target) return (await getHostGroup(db, userId, clock))!
  const [restaurant] = await db.select({ id: restaurants.id }).from(restaurants).where(eq(restaurants.id, target)).limit(1)
  if (!restaurant) throw notFound('RESTAURANT_NOT_FOUND', 'Restaurant not found.')
  await db.transaction(async (tx) => {
    await tx.update(groupOrders).set({ closedAt: new Date() }).where(and(eq(groupOrders.hostUserId, userId), isNull(groupOrders.closedAt)))
    // Two taps at once: the second insert loses to the unique index and the first link is used.
    await tx.insert(groupOrders).values({ code: randomBytes(16).toString('base64url'), hostUserId: userId, restaurantId: target }).onConflictDoNothing()
  })
  return (await getHostGroup(db, userId, clock))!
}

export async function getHostGroup(db: Database, userId: string, clock: () => Date): Promise<HostGroupDto | null> {
  const group = await openGroupOf(db, userId)
  if (!group) return null
  const [cart, contributions, members] = await Promise.all([getCart(db, userId, clock), contributionsOf(db, group.id), memberNames(db, group.id)])
  const sameRestaurant = cart.restaurant?.id === group.restaurantId
  return { code: group.code, restaurantId: group.restaurantId, members, lines: sameRestaurant ? splitLines(cart, contributions) : [] }
}

export async function closeGroup(db: Database, userId: string): Promise<void> {
  await db.update(groupOrders).set({ closedAt: new Date() }).where(and(eq(groupOrders.hostUserId, userId), isNull(groupOrders.closedAt)))
}

async function groupByCode(db: Database, code: string): Promise<GroupRow> {
  if (!/^[A-Za-z0-9_-]{22}$/.test(code)) throw groupNotFound()
  const [row] = await db.select().from(groupOrders).where(eq(groupOrders.code, code)).limit(1)
  if (!row) throw groupNotFound()
  return row
}

async function memberOf(db: Database, groupId: string, memberKey: string | undefined) {
  if (!memberKey || !isUuid(memberKey)) return null
  const [row] = await db.select().from(groupMembers).where(and(eq(groupMembers.id, memberKey), eq(groupMembers.groupId, groupId))).limit(1)
  return row ?? null
}

/** What a friend sees. Never includes the host's address, email, allergens or other orders. */
export async function getGuestGroup(db: Database, code: string, memberKey: string | undefined, clock: () => Date): Promise<GuestGroupDto> {
  const group = await groupByCode(db, code)
  const [profile, menu, cart, contributions, members, me] = await Promise.all([
    requireProfileRow(db, group.hostUserId),
    getMenu(db, group.hostUserId, group.restaurantId, {}, clock()),
    getCart(db, group.hostUserId, clock),
    contributionsOf(db, group.id),
    memberNames(db, group.id),
    memberOf(db, group.id, memberKey),
  ])
  let orderStatus: string | null = null
  if (group.orderId) {
    const [order] = await db.select({ status: orders.status }).from(orders).where(eq(orders.id, group.orderId)).limit(1)
    orderStatus = order?.status ?? null
  }
  const open = group.closedAt === null
  const live = open && cart.restaurant?.id === group.restaurantId
  const lines = live ? splitLines(cart, contributions) : []
  const { restaurant } = menu
  return {
    hostName: profile.name.trim().split(/\s+/)[0] ?? 'Your friend',
    status: group.orderId ? 'ORDERED' : open ? 'OPEN' : 'CLOSED',
    orderStatus,
    restaurant: {
      id: restaurant.id, name: restaurant.name, cuisine: restaurant.cuisine, city: restaurant.city,
      isOrderable: restaurant.isOrderable, isOpen: restaurant.isOpen, openHours: restaurant.openHours,
    },
    menu: open ? menu.items : [],
    hiddenDishes: menu.hiddenByPreferences,
    items: live
      ? cart.items.map((i) => ({
        dishId: i.dishId, name: i.name, vegType: i.vegType, quantity: i.quantity, lineTotalPaise: i.lineTotalPaise,
        lines: lines.filter((line) => line.dishId === i.dishId),
      }))
      : [],
    totalPaise: live ? cart.totalPaise : 0,
    members,
    me: me
      ? { name: me.name, quantities: Object.fromEntries(contributions.filter((c) => c.memberId === me.id).map((c) => [c.dishId, c.quantity])) }
      : null,
  }
}

export async function joinGroup(db: Database, code: string, name: string): Promise<{ memberKey: string }> {
  const group = await groupByCode(db, code)
  return await db.transaction(async (tx) => {
    const [locked] = await tx.select().from(groupOrders).where(eq(groupOrders.id, group.id)).for('update')
    if (!locked || locked.closedAt) throw conflict('GROUP_CLOSED', 'This group order is closed.')
    const [count] = await tx.select({ value: sql<number>`count(*)::int` }).from(groupMembers).where(eq(groupMembers.groupId, group.id))
    if ((count?.value ?? 0) >= MAX_GROUP_MEMBERS) throw conflict('GROUP_FULL', `A group can have at most ${MAX_GROUP_MEMBERS} friends.`)
    const [member] = await tx.insert(groupMembers).values({ groupId: group.id, name: name.trim() }).returning({ id: groupMembers.id })
    if (!member) throw new Error('Member insert returned no row')
    return { memberKey: member.id }
  }).then((result) => {
    notifyUser(group.hostUserId)
    return result
  })
}

/** Refusals that say something about the host, or about someone the host mentioned. */
const PRIVATE_REFUSALS = new Set(['DIETARY_VIOLATION', 'ALLERGEN_VIOLATION', 'ALLERGY_UNSPECIFIED', 'UNSUPPORTED_ALLERGEN', 'PROFILE_RESTRICTIONS_INVALID'])

/** One answer for all of them, so a friend cannot tell an allergy from a diet, or whose it is. */
function withoutReason(error: unknown): unknown {
  if (!(error instanceof AppError) || !PRIVATE_REFUSALS.has(error.code)) return error
  return unprocessable('DIETARY_VIOLATION', "This dish can't be added to this group order.")
}

/**
 * Sets how many of one dish this friend wants (0 removes it) by applying the difference to the host's
 * cart. The change goes through the ordinary cart functions as the host, so the host's diet, allergens,
 * city and opening-hours rules all apply, and any order already prepared becomes out of date.
 */
export async function setGuestQuantity(
  db: Database, code: string, memberKey: string | undefined, dishId: string, quantity: number, clock: () => Date,
): Promise<void> {
  const group = await groupByCode(db, code)
  const host = group.hostUserId
  await db.transaction(async (tx) => {
    const executor = tx as unknown as Database
    const member = await memberOf(executor, group.id, memberKey)
    if (!member) throw new AppError(403, 'GROUP_JOIN_REQUIRED', 'Join the group with your name first.')
    // One friend at a time per host. The lock is exclusive because the first friend finds no cart row to
    // lock: with a shared lock, several friends would each wait for the others and most would fail.
    // Checkout takes the profile first too (shared), so it queues here instead of deadlocking.
    await tx.select({ id: userProfiles.userId }).from(userProfiles).where(eq(userProfiles.userId, host)).for('update')
    const [cart] = await tx.select().from(carts).where(and(eq(carts.userId, host), eq(carts.status, 'ACTIVE'))).for('update')
    const [locked] = await tx.select().from(groupOrders).where(eq(groupOrders.id, group.id)).for('update')
    if (!locked || locked.closedAt) throw conflict('GROUP_CLOSED', 'This group order is closed.')
    if (cart && cart.restaurantId !== group.restaurantId) {
      throw conflict('GROUP_RESTAURANT_CHANGED', 'The host has switched to another restaurant. Ask them for a new link.')
    }
    const mine = and(eq(groupItems.memberId, member.id), eq(groupItems.dishId, dishId))
    const [previous] = await tx.select().from(groupItems).where(mine).limit(1)
    const [inCart] = cart
      ? await tx.select({ quantity: cartItems.quantity }).from(cartItems).where(and(eq(cartItems.cartId, cart.id), eq(cartItems.dishId, dishId))).limit(1)
      : []
    const current = inCart?.quantity ?? 0
    // The host may already have removed some; never take away more than is really there.
    const change = quantity - Math.min(previous?.quantity ?? 0, current)
    const next = current + change
    if (next > MAX_ITEM_QUANTITY) throw unprocessable('INVALID_QUANTITY', `At most ${MAX_ITEM_QUANTITY} of one dish.`)
    if (change > 0 && current === 0) await addItem(executor, host, { restaurantId: group.restaurantId, dishId, quantity: next }, clock)
    else if (change !== 0 && next > 0) await updateItem(executor, host, dishId, next, clock)
    else if (change < 0) await removeItem(executor, host, dishId, clock)

    if (quantity === 0) await tx.delete(groupItems).where(mine)
    else {
      await tx.insert(groupItems).values({ groupId: group.id, memberId: member.id, dishId, quantity })
        .onConflictDoUpdate({ target: [groupItems.memberId, groupItems.dishId], set: { quantity } })
    }
  }).catch((error: unknown) => { throw withoutReason(error) })
  notifyUser(host)
}
