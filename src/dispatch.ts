import type { AppConfig } from './config.js';
import type { Db } from './db.js';
import { AppError } from './errors.js';
import { newId } from './crypto.js';
import { boundingBox, haversineKm, type LatLng } from './geo.js';
import type { RealtimeHub } from './realtime.js';
import { getOrderRow, getRiderRow, isRiderFresh } from './serializers.js';
import { buildTrackingPayload } from './tracking.js';
import type { DispatchJobRow, OfferRow, OrderRow, UserRow } from './types.js';

export interface RiderCandidate {
  id: string;
  lat: number;
  lng: number;
  capacity: number;
  active_orders: number;
  pending_offers: number;
  reserved_orders: number;
  distance_km: number;
}

export type DispatchActionResult =
  | { action: 'none' }
  | { action: 'wait'; orderId: string; changed: boolean }
  | { action: 'offered'; orderId: string; offerId: string; riderId: string; expiresAt: number };

export interface AcceptSuccess {
  ok: true;
  order: OrderRow;
  offer: OfferRow;
  rider: UserRow;
}

export interface AcceptFailure {
  ok: false;
  error: AppError;
  changedOrderId?: string;
}

export type AcceptOutcome = AcceptSuccess | AcceptFailure;

export function publishOrderRefresh(
  db: Db,
  config: AppConfig,
  hub: RealtimeHub,
  orderId: string,
  type: 'snapshot' | 'order_update' | 'rider_location' = 'order_update',
  now: number = Date.now(),
): void {
  const payload = buildTrackingPayload(db, config, orderId, type, now);
  if (payload) hub.publish(orderId, payload);
}

export function enqueueDispatch(
  db: Db,
  orderId: string,
  now: number,
  runAt: number = now,
): boolean {
  const result = db
    .prepare(
      `INSERT OR IGNORE INTO dispatch_jobs
         (type, order_id, run_at, status, attempts, locked_at, created_at, updated_at)
       VALUES ('dispatch', ?, ?, 'queued', 0, NULL, ?, ?)`,
    )
    .run(orderId, runAt, now, now);
  return result.changes > 0;
}

/**
 * Finds riders that are online, have spare capacity, are inside the radius,
 * and have not already been offered this order. Active orders plus pending
 * offers reserve seats, so one rider is never over-offered. Uses the R*Tree
 * bounding box to narrow candidates, then exact haversine distance in JS.
 */
export function nearestAvailableRiders(
  db: Db,
  center: LatLng,
  radiusKm: number,
  now: number,
  config: AppConfig,
  excludeRiderIds: ReadonlySet<string> = new Set(),
): RiderCandidate[] {
  const box = boundingBox(center, radiusKm);
  const cutoff = now - config.riderOfflineMs;
  const rows = db
    .prepare(
      `SELECT u.id, u.lat, u.lng, u.capacity, u.active_orders,
              (SELECT COUNT(*)
                 FROM offers po
                WHERE po.rider_id = u.id AND po.status = 'pending'
                  AND po.expires_at > ?) AS pending_offers
         FROM rider_geo g
         JOIN users u ON u.rowid = g.rid
        WHERE g.min_lat <= ? AND g.max_lat >= ?
          AND g.min_lng <= ? AND g.max_lng >= ?
          AND u.role = 'rider'
          AND u.is_online = 1
          AND u.last_seen_at IS NOT NULL
          AND u.last_seen_at >= ?
          AND u.active_orders < u.capacity
          AND u.lat IS NOT NULL AND u.lng IS NOT NULL`,
    )
    .all(now, box.maxLat, box.minLat, box.maxLng, box.minLng, cutoff) as Array<{
    id: string;
    lat: number;
    lng: number;
    capacity: number;
    active_orders: number;
    pending_offers: number;
  }>;

  const candidates: RiderCandidate[] = [];
  for (const row of rows) {
    if (excludeRiderIds.has(row.id)) continue;
    const reserved = row.active_orders + row.pending_offers;
    // Pending offers reserve a seat. This prevents over-offering and spreads
    // ties across riders instead of sending every order to one rider.
    if (reserved >= row.capacity) continue;
    const distance = haversineKm(center, { lat: row.lat, lng: row.lng });
    if (distance <= radiusKm) {
      candidates.push({
        id: row.id,
        lat: row.lat,
        lng: row.lng,
        capacity: row.capacity,
        active_orders: row.active_orders,
        pending_offers: row.pending_offers,
        reserved_orders: reserved,
        distance_km: distance,
      });
    }
  }
  candidates.sort(
    (a, b) =>
      a.distance_km - b.distance_km ||
      a.reserved_orders - b.reserved_orders ||
      a.active_orders - b.active_orders ||
      a.id.localeCompare(b.id),
  );
  return candidates;
}

/**
 * One dispatch attempt for an order. Must run inside an IMMEDIATE transaction
 * (the worker wraps it). It creates at most one pending offer for the order
 * and never assigns an order without a rider accepting that exact offer.
 */
export function dispatchOrderAttempt(
  db: Db,
  config: AppConfig,
  orderId: string,
  now: number,
): DispatchActionResult {
  const order = getOrderRow(db, orderId);
  if (!order || order.status !== 'READY' || order.rider_id) return { action: 'none' };

  const pending = db
    .prepare("SELECT * FROM offers WHERE order_id = ? AND status = 'pending'")
    .get(orderId) as OfferRow | undefined;
  if (pending) {
    const pendingRider = getRiderRow(db, pending.rider_id);
    const stillValid =
      pending.expires_at > now && pendingRider !== undefined && isRiderFresh(pendingRider, config, now);
    if (stillValid) return { action: 'none' };
    db.prepare(
      "UPDATE offers SET status = 'expired', responded_at = ? WHERE id = ? AND status = 'pending'",
    ).run(now, pending.id);
  }

  const previousOffers = db
    .prepare('SELECT rider_id FROM offers WHERE order_id = ?')
    .all(orderId) as Array<{ rider_id: string }>;
  const exclude = new Set(previousOffers.map((o) => o.rider_id));

  const candidates = nearestAvailableRiders(
    db,
    { lat: order.pickup_lat, lng: order.pickup_lng },
    config.dispatchRadiusKm,
    now,
    config,
    exclude,
  );

  if (candidates.length === 0) {
    const changed = db.prepare(
      `UPDATE orders
          SET dispatch_status = 'SEARCHING', updated_at = ?
        WHERE id = ? AND status = 'READY' AND rider_id IS NULL
          AND dispatch_status <> 'SEARCHING'`,
    ).run(now, orderId);
    enqueueDispatch(db, orderId, now, now + config.dispatchRetryMs);
    return { action: 'wait', orderId, changed: changed.changes > 0 };
  }

  const rider = candidates[0];
  const offerId = newId('off');
  const expiresAt = now + config.offerTtlMs;
  try {
    db.prepare(
      `INSERT INTO offers (id, order_id, rider_id, status, expires_at, created_at, responded_at)
       VALUES (?, ?, ?, 'pending', ?, ?, NULL)`,
    ).run(offerId, orderId, rider.id, expiresAt, now);
  } catch (err) {
    // The partial unique index protects against a duplicate live offer.
    const pendingNow = db
      .prepare("SELECT 1 FROM offers WHERE order_id = ? AND status = 'pending'")
      .get(orderId);
    if (pendingNow) return { action: 'none' };
    throw err;
  }

  db.prepare(
    `UPDATE orders
        SET dispatch_status = 'OFFERED', updated_at = ?
      WHERE id = ? AND status = 'READY' AND rider_id IS NULL`,
  ).run(now, orderId);

  return {
    action: 'offered',
    orderId,
    offerId,
    riderId: rider.id,
    expiresAt,
  };
}

/**
 * Runs a dispatch attempt in its own IMMEDIATE transaction. SQLite serializes
 * writers, and the unique indexes are the final guard for one live offer/order.
 */
export function runDispatchAttempt(
  db: Db,
  config: AppConfig,
  orderId: string,
  now: number,
): DispatchActionResult {
  const tx = db.transaction(() => dispatchOrderAttempt(db, config, orderId, now));
  return tx.immediate();
}

/**
 * Accepts an offer atomically: offer state, rider capacity and order ownership
 * all change in one transaction or none of them change.
 */
export function acceptOffer(
  db: Db,
  config: AppConfig,
  riderId: string,
  offerId: string,
  now: number,
): AcceptOutcome {
  const tx = db.transaction((): AcceptOutcome => {
    const offer = db.prepare('SELECT * FROM offers WHERE id = ?').get(offerId) as
      | OfferRow
      | undefined;
    if (!offer) {
      return { ok: false, error: new AppError(404, 'OFFER_NOT_FOUND', 'The offer does not exist.') };
    }
    if (offer.rider_id !== riderId) {
      return {
        ok: false,
        error: new AppError(403, 'FORBIDDEN', 'This offer belongs to another rider.'),
      };
    }
    if (offer.status === 'accepted') {
      return {
        ok: false,
        error: new AppError(409, 'OFFER_ALREADY_ACCEPTED', 'This offer was already accepted.'),
      };
    }
    if (offer.status !== 'pending') {
      return {
        ok: false,
        error: new AppError(409, 'OFFER_EXPIRED', 'This offer is no longer active.'),
      };
    }

    const order = getOrderRow(db, offer.order_id);
    if (!order || order.status !== 'READY' || order.rider_id) {
      db.prepare(
        "UPDATE offers SET status = 'superseded', responded_at = ? WHERE id = ? AND status = 'pending'",
      ).run(now, offer.id);
      return {
        ok: false,
        error: new AppError(409, 'ORDER_NOT_AVAILABLE', 'This order is no longer available.'),
      };
    }

    const rider = getRiderRow(db, riderId);
    if (!rider || !isRiderFresh(rider, config, now)) {
      db.prepare(
        "UPDATE offers SET status = 'expired', responded_at = ? WHERE id = ? AND status = 'pending'",
      ).run(now, offer.id);
      db.prepare(
        "UPDATE orders SET dispatch_status = 'SEARCHING', updated_at = ? WHERE id = ? AND status = 'READY' AND rider_id IS NULL",
      ).run(now, order.id);
      enqueueDispatch(db, order.id, now);
      return {
        ok: false,
        error: new AppError(
          409,
          'RIDER_OFFLINE',
          'The rider is offline. The order will be offered to another rider.',
        ),
        changedOrderId: order.id,
      };
    }

    if (offer.expires_at <= now) {
      db.prepare(
        "UPDATE offers SET status = 'expired', responded_at = ? WHERE id = ? AND status = 'pending'",
      ).run(now, offer.id);
      db.prepare(
        "UPDATE orders SET dispatch_status = 'SEARCHING', updated_at = ? WHERE id = ? AND status = 'READY' AND rider_id IS NULL",
      ).run(now, order.id);
      enqueueDispatch(db, order.id, now);
      return {
        ok: false,
        error: new AppError(409, 'OFFER_EXPIRED', 'The offer expired. It was sent to the next rider.'),
        changedOrderId: order.id,
      };
    }

    // Capacity is enforced in the UPDATE predicate. Even if two accept calls
    // race for the same rider, only one can increment below the capacity.
    const capacityUpdate = db
      .prepare(
        `UPDATE users
            SET active_orders = active_orders + 1
          WHERE id = ? AND role = 'rider'
            AND active_orders < capacity
            AND is_online = 1
            AND last_seen_at IS NOT NULL
            AND last_seen_at >= ?`,
      )
      .run(riderId, now - config.riderOfflineMs);
    if (capacityUpdate.changes !== 1) {
      return {
        ok: false,
        error: new AppError(
          409,
          'RIDER_AT_CAPACITY',
          'The rider is already carrying the maximum number of orders.',
        ),
      };
    }

    const offerUpdate = db
      .prepare(
        "UPDATE offers SET status = 'accepted', responded_at = ? WHERE id = ? AND status = 'pending'",
      )
      .run(now, offer.id);
    if (offerUpdate.changes !== 1) {
      // Roll back the capacity increment by throwing inside the transaction.
      throw new AppError(409, 'OFFER_NOT_ACTIVE', 'The offer is no longer active.');
    }

    const orderUpdate = db
      .prepare(
        `UPDATE orders
            SET rider_id = ?, dispatch_status = 'ASSIGNED', updated_at = ?
          WHERE id = ? AND status = 'READY' AND rider_id IS NULL`,
      )
      .run(riderId, now, order.id);
    if (orderUpdate.changes !== 1) {
      throw new AppError(409, 'ORDER_NOT_AVAILABLE', 'This order is no longer available.');
    }

    db.prepare(
      "DELETE FROM dispatch_jobs WHERE order_id = ? AND type = 'dispatch' AND status = 'queued'",
    ).run(order.id);

    const updatedOrder = getOrderRow(db, order.id)!;
    const updatedOffer = db.prepare('SELECT * FROM offers WHERE id = ?').get(offer.id) as OfferRow;
    const updatedRider = getRiderRow(db, riderId)!;
    return { ok: true, order: updatedOrder, offer: updatedOffer, rider: updatedRider };
  });

  try {
    return tx.immediate();
  } catch (err) {
    if (err instanceof AppError) {
      return { ok: false, error: err };
    }
    throw err;
  }
}

/**
 * Expiry scan. Any pending offer past its deadline or belonging to a rider who
 * has gone silent is expired, and the order is queued for the next rider.
 */
export function reapOffers(
  db: Db,
  config: AppConfig,
  now: number,
): { affectedOrders: string[]; ridersMarkedOffline: number } {
  const tx = db.transaction(() => {
    const cutoff = now - config.riderOfflineMs;
    const offline = db
      .prepare(
        `UPDATE users
            SET is_online = 0
          WHERE role = 'rider' AND is_online = 1
            AND (last_seen_at IS NULL OR last_seen_at < ?)`,
      )
      .run(cutoff);

    const stale = db
      .prepare(
        `SELECT o.id, o.order_id
           FROM offers o
           JOIN users u ON u.id = o.rider_id
          WHERE o.status = 'pending'
            AND (o.expires_at <= ?
                 OR u.is_online = 0
                 OR u.last_seen_at IS NULL
                 OR u.last_seen_at < ?)`,
      )
      .all(now, cutoff) as Array<{ id: string; order_id: string }>;

    const affected = new Set<string>();
    for (const offer of stale) {
      const changed = db
        .prepare(
          "UPDATE offers SET status = 'expired', responded_at = ? WHERE id = ? AND status = 'pending'",
        )
        .run(now, offer.id);
      if (changed.changes !== 1) continue;

      const order = getOrderRow(db, offer.order_id);
      if (order && order.status === 'READY' && !order.rider_id) {
        db.prepare(
          `UPDATE orders
              SET dispatch_status = CASE WHEN dispatch_status = 'OFFERED' THEN 'SEARCHING' ELSE dispatch_status END,
                  updated_at = ?
            WHERE id = ? AND status = 'READY' AND rider_id IS NULL`,
        ).run(now, order.id);
        enqueueDispatch(db, order.id, now);
        affected.add(order.id);
      }
    }
    return { affectedOrders: [...affected], ridersMarkedOffline: offline.changes };
  });

  return tx.immediate();
}

export interface ClaimedJob extends DispatchJobRow {}

export function claimDueJobs(db: Db, now: number, limit: number): ClaimedJob[] {
  return db
    .prepare(
      `UPDATE dispatch_jobs
          SET status = 'processing', locked_at = ?
        WHERE id IN (
          SELECT id FROM dispatch_jobs
           WHERE status = 'queued' AND run_at <= ?
           ORDER BY run_at ASC, id ASC
           LIMIT ?
        )
        RETURNING *`,
    )
    .all(now, now, limit) as ClaimedJob[];
}
