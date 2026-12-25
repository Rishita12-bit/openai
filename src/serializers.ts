import type { Db } from './db.js';
import type { AppConfig } from './config.js';
import type { OfferRow, OrderRow, StoredOrderItem, UserRow } from './types.js';

export function iso(ms: number | null | undefined): string | null {
  return ms === null || ms === undefined ? null : new Date(ms).toISOString();
}

export function roundMoney(value: number): number {
  return Math.round((value + Number.EPSILON) * 100) / 100;
}

export function parseItems(itemsJson: string): StoredOrderItem[] {
  try {
    const parsed = JSON.parse(itemsJson) as unknown;
    return Array.isArray(parsed) ? (parsed as StoredOrderItem[]) : [];
  } catch {
    return [];
  }
}

export function serializeOrder(row: OrderRow) {
  return {
    id: row.id,
    status: row.status,
    total: row.total,
    currency: row.currency,
    payment_status: row.payment_status,
    payment_amount: row.payment_amount,
    paid_at: iso(row.paid_at),
    customer_id: row.customer_id,
    restaurant_id: row.restaurant_id,
    rider_id: row.rider_id,
    items: parseItems(row.items_json),
    pickup_location: { lat: row.pickup_lat, lng: row.pickup_lng },
    delivery_location: {
      lat: row.delivery_lat,
      lng: row.delivery_lng,
      address: row.delivery_address,
    },
    notes: row.notes,
    dispatch_status: row.dispatch_status,
    created_at: iso(row.created_at),
    updated_at: iso(row.updated_at),
    accepted_at: iso(row.accepted_at),
    ready_at: iso(row.ready_at),
    picked_up_at: iso(row.picked_up_at),
    delivered_at: iso(row.delivered_at),
    cancelled_at: iso(row.cancelled_at),
    cancel_reason: row.cancel_reason,
  };
}

export type OrderView = ReturnType<typeof serializeOrder>;

export function getOrderRow(db: Db, orderId: string): OrderRow | undefined {
  return db.prepare('SELECT * FROM orders WHERE id = ?').get(orderId) as OrderRow | undefined;
}

export function getUserRow(db: Db, userId: string): UserRow | undefined {
  return db.prepare('SELECT * FROM users WHERE id = ?').get(userId) as UserRow | undefined;
}

export function getRiderRow(db: Db, riderId: string): UserRow | undefined {
  return db.prepare("SELECT * FROM users WHERE id = ? AND role = 'rider'").get(riderId) as
    | UserRow
    | undefined;
}

export function isRiderFresh(rider: UserRow, config: AppConfig, now: number): boolean {
  return (
    rider.is_online === 1 &&
    rider.last_seen_at !== null &&
    now - rider.last_seen_at <= config.riderOfflineMs
  );
}

export function serializeRiderPublic(rider: UserRow, config: AppConfig, now: number) {
  const online = isRiderFresh(rider, config, now);
  return {
    id: rider.id,
    name: rider.name,
    role: 'rider',
    capacity: rider.capacity ?? 0,
    active_orders: rider.active_orders,
    online,
    last_seen_at: iso(rider.last_seen_at),
    seconds_since_ping:
      rider.last_seen_at === null ? null : Math.max(0, Math.floor((now - rider.last_seen_at) / 1000)),
    location:
      rider.lat !== null && rider.lng !== null
        ? { lat: rider.lat, lng: rider.lng, heading: rider.heading, speed_kmh: rider.speed_kmh }
        : null,
  };
}

export function serializeOfferView(offer: OfferRow) {
  return { offer_id: offer.id, order_id: offer.order_id };
}
