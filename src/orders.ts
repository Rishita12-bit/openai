import type { AppConfig } from './config.js';
import type { Db } from './db.js';
import type { AuthService, AuthUser } from './auth.js';
import { newId, stableStringify } from './crypto.js';
import { enqueueDispatch, publishOrderRefresh } from './dispatch.js';
import { AppError } from './errors.js';
import { isValidLatLng, type LatLng } from './geo.js';
import type { RealtimeHub } from './realtime.js';
import {
  getOrderRow,
  getUserRow,
  roundMoney,
  serializeOrder,
  type OrderView,
} from './serializers.js';
import type { DispatchWorker } from './worker.js';
import {
  ORDER_STATUSES,
  type OrderRow,
  type OrderStatus,
  type StoredOrderItem,
  type UserRow,
} from './types.js';

export interface AppContext {
  config: AppConfig;
  db: Db;
  auth: AuthService;
  hub: RealtimeHub;
  worker: DispatchWorker;
}

export interface CreateOrderResult {
  order: OrderView;
  replayed: boolean;
}

interface NormalizedOrderInput {
  restaurantId: string;
  items: StoredOrderItem[];
  total: number;
  delivery: LatLng | null;
  deliveryAddress: string | null;
  notes: string | null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function asFiniteNumber(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = Number(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return undefined;
}

function validationError(message: string, details?: unknown): AppError {
  return new AppError(400, 'VALIDATION_ERROR', message, details);
}

function parseLocation(raw: unknown): LatLng | null {
  if (!isRecord(raw)) return null;
  const lat = asFiniteNumber(raw.lat ?? raw.latitude);
  const lng = asFiniteNumber(raw.lng ?? raw.longitude ?? raw.lon);
  if (lat === undefined || lng === undefined) {
    throw validationError('Delivery location must include numeric lat and lng.');
  }
  if (!isValidLatLng(lat, lng)) {
    throw validationError('Delivery location is outside the valid latitude/longitude range.');
  }
  return { lat, lng };
}

export function normalizeOrderBody(raw: unknown): NormalizedOrderInput {
  if (!isRecord(raw)) throw validationError('Request body must be a JSON object.');

  const restaurantRaw = raw.restaurant_id ?? raw.restaurantId;
  if (typeof restaurantRaw !== 'string' || restaurantRaw.trim() === '') {
    throw validationError('restaurant_id is required.');
  }
  const restaurantId = restaurantRaw.trim();
  if (restaurantId.length > 128) throw validationError('restaurant_id is too long.');

  let items: StoredOrderItem[] = [];
  let total: number;

  const rawItems = raw.items;
  if (rawItems !== undefined && rawItems !== null) {
    if (!Array.isArray(rawItems)) throw validationError('items must be an array.');
    if (rawItems.length > 100) throw validationError('An order can have at most 100 items.');
    for (let i = 0; i < rawItems.length; i++) {
      const entry = rawItems[i];
      if (!isRecord(entry)) throw validationError(`items[${i}] must be an object.`);
      const quantity = asFiniteNumber(entry.quantity ?? entry.qty ?? 1);
      const price = asFiniteNumber(entry.price ?? entry.unit_price ?? entry.unitPrice ?? entry.amount);
      if (quantity === undefined || !Number.isInteger(quantity) || quantity < 1 || quantity > 100) {
        throw validationError(`items[${i}].quantity must be an integer from 1 to 100.`);
      }
      if (price === undefined || price < 0 || price > 1_000_000) {
        throw validationError(`items[${i}].price must be a number from 0 to 1000000.`);
      }
      const nameRaw = entry.name ?? entry.title ?? `Item ${i + 1}`;
      if (typeof nameRaw !== 'string' || nameRaw.trim() === '' || nameRaw.length > 200) {
        throw validationError(`items[${i}].name must be a non-empty string of at most 200 characters.`);
      }
      const item: StoredOrderItem = {
        name: nameRaw.trim(),
        quantity,
        price: roundMoney(price),
      };
      const menuItemId = entry.menu_item_id ?? entry.menuItemId ?? entry.item_id;
      if (typeof menuItemId === 'string' && menuItemId.length <= 128) item.menu_item_id = menuItemId;
      items.push(item);
    }
  }

  if (items.length > 0) {
    total = roundMoney(items.reduce((sum, item) => sum + item.price * item.quantity, 0));
  } else {
    const directTotal = asFiniteNumber(raw.total ?? raw.amount);
    if (directTotal === undefined || directTotal <= 0 || directTotal > 10_000_000) {
      throw validationError('Provide a non-empty items array with prices, or a positive total.');
    }
    total = roundMoney(directTotal);
    items = [{ name: 'Order', quantity: 1, price: total }];
  }

  let delivery: LatLng | null = null;
  const locationCandidates = [
    raw.delivery_location,
    raw.deliveryLocation,
    raw.dropoff,
    raw.dropoff_location,
    raw.dropoffLocation,
    raw.destination,
    isRecord(raw.delivery_address) ? raw.delivery_address : undefined,
    isRecord(raw.address) ? raw.address : undefined,
  ];
  for (const candidate of locationCandidates) {
    if (candidate !== undefined && candidate !== null) {
      delivery = parseLocation(candidate);
      break;
    }
  }
  if (!delivery && (raw.delivery_lat !== undefined || raw.delivery_lng !== undefined)) {
    delivery = parseLocation({
      lat: raw.delivery_lat ?? raw.lat,
      lng: raw.delivery_lng ?? raw.lng,
    });
  }

  let deliveryAddress: string | null = null;
  const addressRaw = raw.delivery_address ?? raw.address;
  if (typeof addressRaw === 'string' && addressRaw.trim() !== '') {
    if (addressRaw.length > 500) throw validationError('delivery_address is too long.');
    deliveryAddress = addressRaw.trim();
  } else if (isRecord(raw.delivery_location) && typeof raw.delivery_location.address === 'string') {
    deliveryAddress = raw.delivery_location.address.slice(0, 500);
  }

  let notes: string | null = null;
  if (raw.notes !== undefined && raw.notes !== null) {
    if (typeof raw.notes !== 'string') throw validationError('notes must be a string.');
    if (raw.notes.length > 1000) throw validationError('notes must be at most 1000 characters.');
    notes = raw.notes.trim() || null;
  }

  return { restaurantId, items, total, delivery, deliveryAddress, notes };
}

function clampLat(lat: number): number {
  return Math.max(-90, Math.min(90, lat));
}

function normalizeLng(lng: number): number {
  let value = lng;
  while (value > 180) value -= 360;
  while (value < -180) value += 360;
  return value;
}

function replayedOrderResult(
  db: Db,
  existing: { request_hash: string; order_id: string },
  requestHash: string,
): CreateOrderResult {
  if (existing.request_hash !== requestHash) {
    throw new AppError(
      409,
      'IDEMPOTENCY_KEY_REUSED',
      'This Idempotency-Key was already used with a different request body.',
    );
  }
  const order = getOrderRow(db, existing.order_id);
  if (!order) throw new AppError(500, 'INTERNAL_ERROR', 'The stored order for this key is missing.');
  return { order: serializeOrder(order), replayed: true };
}

export function createOrder(
  ctx: AppContext,
  user: AuthUser,
  idempotencyKeyRaw: string | undefined,
  rawBody: unknown,
): CreateOrderResult {
  const idempotencyKey = (idempotencyKeyRaw ?? '').trim();
  if (!idempotencyKey) {
    throw new AppError(400, 'IDEMPOTENCY_KEY_REQUIRED', 'The Idempotency-Key header is required.');
  }
  if (idempotencyKey.length > 200) {
    throw new AppError(400, 'INVALID_IDEMPOTENCY_KEY', 'Idempotency-Key must be at most 200 characters.');
  }

  const input = normalizeOrderBody(rawBody);
  const requestHash = stableStringify(rawBody);
  const { db } = ctx;

  const execute = () =>
    db.transaction((): CreateOrderResult => {
      const existing = db
        .prepare('SELECT request_hash, order_id FROM idempotency_keys WHERE customer_id = ? AND key = ?')
        .get(user.id, idempotencyKey) as { request_hash: string; order_id: string } | undefined;
      if (existing) return replayedOrderResult(db, existing, requestHash);

      const restaurant = getUserRow(db, input.restaurantId);
      if (!restaurant || restaurant.role !== 'restaurant') {
        throw new AppError(404, 'RESTAURANT_NOT_FOUND', 'The restaurant does not exist.');
      }

      const restaurantPos = {
        lat: restaurant.lat ?? 0,
        lng: restaurant.lng ?? 0,
      };
      // If the client did not send a drop-off point, use a deterministic point
      // about 1.5 km from the restaurant so tracking/ETA still has a target.
      const delivery = input.delivery ?? {
        lat: clampLat(restaurantPos.lat + 0.01),
        lng: normalizeLng(restaurantPos.lng + 0.01),
      };

      const now = Date.now();
      const orderId = newId('ord');
      db.prepare(
        `INSERT INTO orders (
           id, customer_id, restaurant_id, status, payment_status, payment_amount, paid_at,
           total, currency, items_json, pickup_lat, pickup_lng,
           delivery_lat, delivery_lng, delivery_address, notes, rider_id, dispatch_status,
           accepted_at, ready_at, picked_up_at, delivered_at, cancelled_at, cancel_reason,
           created_at, updated_at
         ) VALUES (
           ?, ?, ?, 'PLACED', 'PENDING', NULL, NULL,
           ?, 'USD', ?, ?, ?,
           ?, ?, ?, ?, NULL, 'NOT_READY',
           NULL, NULL, NULL, NULL, NULL, NULL,
           ?, ?
         )`,
      ).run(
        orderId,
        user.id,
        restaurant.id,
        input.total,
        JSON.stringify(input.items),
        restaurantPos.lat,
        restaurantPos.lng,
        delivery.lat,
        delivery.lng,
        input.deliveryAddress,
        input.notes,
        now,
        now,
      );

      db.prepare(
        `INSERT INTO idempotency_keys (customer_id, key, request_hash, order_id, created_at)
         VALUES (?, ?, ?, ?, ?)`,
      ).run(user.id, idempotencyKey, requestHash, orderId, now);

      const order = getOrderRow(db, orderId)!;
      return { order: serializeOrder(order), replayed: false };
    }).immediate();

  try {
    return execute();
  } catch (err) {
    // Handles a duplicate idempotency insert from another process.
    const existing = db
      .prepare('SELECT request_hash, order_id FROM idempotency_keys WHERE customer_id = ? AND key = ?')
      .get(user.id, idempotencyKey) as { request_hash: string; order_id: string } | undefined;
    if (existing && !(err instanceof AppError)) {
      return replayedOrderResult(db, existing, requestHash);
    }
    throw err;
  }
}

const LEGAL_TARGETS: Record<OrderStatus, readonly OrderStatus[]> = {
  PLACED: ['ACCEPTED', 'CANCELLED'],
  ACCEPTED: ['READY', 'CANCELLED'],
  READY: ['PICKED_UP', 'CANCELLED'],
  PICKED_UP: ['DELIVERED', 'CANCELLED'],
  DELIVERED: [],
  CANCELLED: [],
};

function requireActor(
  order: OrderRow,
  user: AuthUser,
  allowed: boolean,
  message: string,
): void {
  if (!allowed) throw new AppError(403, 'FORBIDDEN', message);
}

export function transitionOrder(
  ctx: AppContext,
  user: AuthUser,
  orderId: string,
  rawTarget: unknown,
  rawReason: unknown,
): OrderView {
  const target = String(rawTarget ?? '').trim().toUpperCase() as OrderStatus;
  if (!ORDER_STATUSES.includes(target)) {
    throw validationError(`status must be one of: ${ORDER_STATUSES.join(', ')}.`);
  }
  let reason: string | null = null;
  if (rawReason !== undefined && rawReason !== null) {
    if (typeof rawReason !== 'string') throw validationError('reason must be a string.');
    if (rawReason.length > 500) throw validationError('reason must be at most 500 characters.');
    reason = rawReason.trim() || null;
  }

  const { db, config, hub, worker } = ctx;

  interface TxResult {
    order: OrderRow;
    refresh: boolean;
    wakeWorker: boolean;
  }

  const tx = db.transaction((): TxResult => {
    const order = getOrderRow(db, orderId);
    if (!order) throw new AppError(404, 'ORDER_NOT_FOUND', 'The order does not exist.');

    const isRestaurantOwner = user.role === 'restaurant' && user.id === order.restaurant_id;
    const isCustomerOwner = user.role === 'customer' && user.id === order.customer_id;
    const isAssignedRider = user.role === 'rider' && order.rider_id !== null && user.id === order.rider_id;
    const isAdmin = user.role === 'admin';
    const current = order.status;
    const now = Date.now();

    // 1. Check the actor is allowed to request this target at all.
    if (target === 'ACCEPTED') {
      requireActor(order, user, isRestaurantOwner || isAdmin, 'Only the order restaurant or an admin can accept an order.');
    } else if (target === 'READY') {
      requireActor(order, user, isRestaurantOwner || isAdmin, 'Only the order restaurant or an admin can mark an order ready.');
    } else if (target === 'PICKED_UP') {
      if (user.role === 'rider' && order.rider_id === null) {
        throw new AppError(409, 'RIDER_NOT_ASSIGNED', 'No rider has accepted this order yet.');
      }
      requireActor(order, user, isAssignedRider || isAdmin, 'Only the assigned rider or an admin can mark an order picked up.');
    } else if (target === 'DELIVERED') {
      if (user.role === 'rider' && order.rider_id === null) {
        throw new AppError(409, 'RIDER_NOT_ASSIGNED', 'No rider has accepted this order yet.');
      }
      requireActor(order, user, isAssignedRider || isAdmin, 'Only the assigned rider or an admin can mark an order delivered.');
    } else if (target === 'CANCELLED') {
      if (user.role === 'customer') {
        requireActor(order, user, isCustomerOwner, 'You can only cancel your own order.');
      } else if (user.role === 'restaurant') {
        requireActor(order, user, isRestaurantOwner, 'You can only cancel orders for your restaurant.');
      } else if (user.role === 'admin') {
        // Admin can cancel while the order is still active.
      } else {
        throw new AppError(403, 'FORBIDDEN', 'Riders cannot cancel orders.');
      }
    }

    // 2. Check the transition is legal from the current state.
    if (current === target) {
      throw new AppError(409, 'INVALID_TRANSITION', `Order is already ${target}.`);
    }
    if (!LEGAL_TARGETS[current].includes(target)) {
      throw new AppError(
        409,
        'INVALID_TRANSITION',
        `Order cannot move from ${current} to ${target}.`,
        { from: current, to: target },
      );
    }

    if (target === 'CANCELLED') {
      if (user.role === 'customer' || user.role === 'restaurant') {
        if (current !== 'PLACED' && current !== 'ACCEPTED') {
          throw new AppError(
            409,
            'CANCELLATION_NOT_ALLOWED',
            `An order cannot be cancelled by the ${user.role} after it is ${current}.`,
          );
        }
      }
    }

    // 3. Apply the transition. Every UPDATE repeats the expected current state.
    if (target === 'ACCEPTED') {
      if (order.payment_status !== 'PAID') {
        throw new AppError(409, 'PAYMENT_REQUIRED', 'The order can be accepted only after payment succeeds.');
      }
      const changed = db
        .prepare(
          "UPDATE orders SET status = 'ACCEPTED', accepted_at = ?, updated_at = ? WHERE id = ? AND status = 'PLACED'",
        )
        .run(now, now, order.id);
      if (changed.changes !== 1) throw new AppError(409, 'CONCURRENT_UPDATE', 'Order changed concurrently.');
    } else if (target === 'READY') {
      const changed = db
        .prepare(
          `UPDATE orders
              SET status = 'READY', ready_at = ?, dispatch_status = 'SEARCHING', updated_at = ?
            WHERE id = ? AND status = 'ACCEPTED'`,
        )
        .run(now, now, order.id);
      if (changed.changes !== 1) throw new AppError(409, 'CONCURRENT_UPDATE', 'Order changed concurrently.');
      // Only enqueue here. The background worker does the actual dispatch.
      enqueueDispatch(db, order.id, now);
    } else if (target === 'PICKED_UP') {
      const changed = db
        .prepare(
          "UPDATE orders SET status = 'PICKED_UP', picked_up_at = ?, updated_at = ? WHERE id = ? AND status = 'READY'",
        )
        .run(now, now, order.id);
      if (changed.changes !== 1) throw new AppError(409, 'CONCURRENT_UPDATE', 'Order changed concurrently.');
    } else if (target === 'DELIVERED') {
      const changed = db
        .prepare(
          `UPDATE orders
              SET status = 'DELIVERED', delivered_at = ?, dispatch_status = 'DELIVERED', updated_at = ?
            WHERE id = ? AND status = 'PICKED_UP'`,
        )
        .run(now, now, order.id);
      if (changed.changes !== 1) throw new AppError(409, 'CONCURRENT_UPDATE', 'Order changed concurrently.');
      if (order.rider_id) {
        db.prepare(
          "UPDATE users SET active_orders = MAX(active_orders - 1, 0) WHERE id = ? AND role = 'rider'",
        ).run(order.rider_id);
      }
    } else if (target === 'CANCELLED') {
      const defaultReason =
        user.role === 'customer'
          ? 'Cancelled by customer'
          : user.role === 'restaurant'
            ? 'Cancelled by restaurant'
            : 'Cancelled by admin';
      const changed = db
        .prepare(
          `UPDATE orders
              SET status = 'CANCELLED', cancelled_at = ?, cancel_reason = ?,
                  dispatch_status = 'CANCELLED', updated_at = ?
            WHERE id = ? AND status = ?`,
        )
        .run(now, reason ?? defaultReason, now, order.id, current);
      if (changed.changes !== 1) throw new AppError(409, 'CONCURRENT_UPDATE', 'Order changed concurrently.');
      db.prepare(
        "UPDATE offers SET status = 'expired', responded_at = ? WHERE order_id = ? AND status = 'pending'",
      ).run(now, order.id);
      db.prepare(
        "DELETE FROM dispatch_jobs WHERE order_id = ? AND type = 'dispatch' AND status = 'queued'",
      ).run(order.id);
      if (order.rider_id) {
        db.prepare(
          "UPDATE users SET active_orders = MAX(active_orders - 1, 0) WHERE id = ? AND role = 'rider'",
        ).run(order.rider_id);
      }
    }

    const updated = getOrderRow(db, order.id)!;
    const wakeWorker =
      target === 'READY' || target === 'DELIVERED' || target === 'CANCELLED';
    return { order: updated, refresh: true, wakeWorker };
  });

  const result = tx.immediate();
  publishOrderRefresh(db, config, hub, orderId, 'order_update', Date.now());
  if (result.wakeWorker) worker.notify();
  return serializeOrder(result.order);
}
