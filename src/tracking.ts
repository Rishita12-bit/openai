import type { AppConfig } from './config.js';
import type { Db } from './db.js';
import { haversineKm, roundEta } from './geo.js';
import { getOrderRow, getRiderRow, isRiderFresh, iso, serializeOrder } from './serializers.js';
import type { OrderRow, UserRow } from './types.js';

export interface EtaView {
  eta_seconds: number;
  eta_minutes: number;
  eta_at: string;
}

export function computeEtaSeconds(order: OrderRow, rider: UserRow, config: AppConfig): number | null {
  if (rider.lat === null || rider.lng === null) return null;
  if (order.status !== 'READY' && order.status !== 'PICKED_UP') return null;

  const riderPos = { lat: rider.lat, lng: rider.lng };
  const pickup = { lat: order.pickup_lat, lng: order.pickup_lng };
  const dropoff = { lat: order.delivery_lat, lng: order.delivery_lng };

  let distanceKm: number;
  if (order.status === 'READY') {
    // Before pickup: ride to the restaurant, then from the restaurant to the customer.
    distanceKm = haversineKm(riderPos, pickup) + haversineKm(pickup, dropoff);
  } else {
    distanceKm = haversineKm(riderPos, dropoff);
  }

  const speedKmh = rider.speed_kmh && rider.speed_kmh > 0 ? rider.speed_kmh : config.riderSpeedKmh;
  return Math.round((distanceKm / speedKmh) * 3600);
}

export function serializeRiderLive(rider: UserRow, config: AppConfig, now: number) {
  return {
    id: rider.id,
    lat: rider.lat,
    lng: rider.lng,
    heading: rider.heading,
    speed_kmh: rider.speed_kmh,
    last_seen_at: iso(rider.last_seen_at),
    online: isRiderFresh(rider, config, now),
  };
}

export function buildTrackingPayload(
  db: Db,
  config: AppConfig,
  orderOrId: OrderRow | string,
  type: 'snapshot' | 'order_update' | 'rider_location',
  now: number = Date.now(),
) {
  const order =
    typeof orderOrId === 'string' ? getOrderRow(db, orderOrId) : orderOrId;
  if (!order) return null;

  const rider = order.rider_id ? getRiderRow(db, order.rider_id) : undefined;
  const etaSec = rider ? computeEtaSeconds(order, rider, config) : null;
  const etas: EtaView | null = etaSec === null ? null : roundEta(etaSec, now);

  return {
    type,
    order_id: order.id,
    status: order.status,
    order: serializeOrder(order),
    rider: rider ? serializeRiderLive(rider, config, now) : null,
    rider_location:
      rider && rider.lat !== null && rider.lng !== null
        ? {
            lat: rider.lat,
            lng: rider.lng,
            heading: rider.heading,
            speed_kmh: rider.speed_kmh,
            updated_at: iso(rider.last_seen_at),
          }
        : null,
    eta: etas,
    eta_seconds: etas?.eta_seconds ?? null,
    eta_minutes: etas?.eta_minutes ?? null,
    eta_at: etas?.eta_at ?? null,
    timestamp: iso(now),
  };
}
