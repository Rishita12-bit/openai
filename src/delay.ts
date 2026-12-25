import type { AppConfig } from './config.js';
import type { Db } from './db.js';
import { getRiderRow, iso } from './serializers.js';
import { computeEtaSeconds } from './tracking.js';
import type { OrderRow } from './types.js';

export interface DelayReason {
  code: string;
  label: string;
  detail: string;
}

export interface DelayClassification {
  order_id: string;
  status: string;
  is_late: boolean;
  late: boolean;
  age_seconds: number;
  delay_minutes: number;
  primary_reason: string;
  primary_label: string;
  summary: string;
  reasons: DelayReason[];
  checked_at: string;
}

const ACCEPT_WINDOW_MS = 2 * 60 * 1000;
const PREP_WINDOW_MS = 15 * 60 * 1000;
const PICKUP_WINDOW_MS = 3 * 60 * 1000;
const DELIVERY_WINDOW_MS = 30 * 60 * 1000;

function mins(ms: number): number {
  return Math.round(Math.max(0, ms) / 600) / 10;
}

export function classifyOrderDelay(
  db: Db,
  config: AppConfig,
  order: OrderRow,
  now: number = Date.now(),
): DelayClassification {
  const reasons: DelayReason[] = [];
  let isLate = false;
  let delayMs = 0;
  let summary = '';

  if (order.status === 'PLACED') {
    const age = now - order.created_at;
    if (order.payment_status !== 'PAID') {
      reasons.push({
        code: 'PAYMENT_PENDING',
        label: 'Payment has not completed',
        detail: 'The order is placed, but the payment provider has not confirmed a successful payment.',
      });
      summary = 'Payment has not completed yet, so the restaurant cannot accept the order.';
      isLate = age > ACCEPT_WINDOW_MS;
      delayMs = age - ACCEPT_WINDOW_MS;
    } else {
      reasons.push({
        code: 'RESTAURANT_NOT_ACCEPTED',
        label: 'Waiting for the restaurant to accept',
        detail: 'Payment is complete. The restaurant has not accepted the order yet.',
      });
      summary = 'Payment is complete, but the restaurant has not accepted the order yet.';
      isLate = age > ACCEPT_WINDOW_MS;
      delayMs = age - ACCEPT_WINDOW_MS;
    }
  } else if (order.status === 'ACCEPTED') {
    const elapsed = now - (order.accepted_at ?? order.updated_at);
    reasons.push({
      code: 'RESTAURANT_PREPARING',
      label: 'The restaurant is preparing the order',
      detail: 'The order was accepted and is not marked ready for pickup yet.',
    });
    summary = 'The restaurant is still preparing the food.';
    isLate = elapsed > PREP_WINDOW_MS;
    delayMs = elapsed - PREP_WINDOW_MS;
  } else if (order.status === 'READY') {
    const offerRows = db
      .prepare('SELECT id, rider_id, status, expires_at, created_at, responded_at FROM offers WHERE order_id = ? ORDER BY created_at ASC')
      .all(order.id) as Array<{
      id: string;
      rider_id: string;
      status: string;
      expires_at: number;
      created_at: number;
      responded_at: number | null;
    }>;
    if (!order.rider_id) {
      const pending = offerRows.find((o) => o.status === 'pending');
      const expired = offerRows.filter((o) => o.status === 'expired');
      const unassignedElapsed = now - (order.ready_at ?? order.updated_at);
      if (pending) {
        reasons.push({
          code: 'OFFER_PENDING',
          label: 'A rider has an active offer',
          detail: `The order is offered to rider ${pending.rider_id}. The offer expires at ${iso(pending.expires_at)} if the rider does not accept.`,
        });
        summary = 'The order is ready and waiting for a rider to accept the current offer.';
      } else if (expired.length > 0) {
        reasons.push({
          code: 'NO_RIDER_ACCEPTED',
          label: 'No rider accepted the offer in time',
          detail: `${expired.length} rider offer${expired.length === 1 ? '' : 's'} expired without acceptance. The order is being offered to other riders.`,
        });
        reasons.push({
          code: 'SEARCHING_FOR_RIDER',
          label: 'Searching for another rider',
          detail: 'Dispatch is still looking for an available rider within the delivery radius.',
        });
        summary =
          'The food is ready, but no rider accepted the offer before the timer ended. Dispatch is looking for another rider.';
      } else {
        reasons.push({
          code: 'SEARCHING_FOR_RIDER',
          label: 'No available rider found yet',
          detail: 'The food is ready. No online rider with free capacity is currently available in the pickup radius.',
        });
        summary = 'The food is ready, but no available rider has been offered the order yet.';
      }
      isLate = (offerRows.length > 0 && unassignedElapsed > config.offerTtlMs) || unassignedElapsed > PICKUP_WINDOW_MS;
      delayMs = offerRows.length > 0 ? unassignedElapsed - config.offerTtlMs : unassignedElapsed - PICKUP_WINDOW_MS;
    } else {
      const acceptedOffer = [...offerRows].reverse().find((o) => o.status === 'accepted');
      const assignedAt = acceptedOffer?.responded_at ?? null;
      const waiting = assignedAt ? now - assignedAt : 0;
      reasons.push({
        code: 'AWAITING_PICKUP',
        label: 'Rider is going to the restaurant',
        detail: `Rider ${order.rider_id} accepted the order and has not picked it up yet.`,
      });
      summary = 'A rider accepted the order and is heading to the restaurant for pickup.';
      isLate = assignedAt !== null && waiting > PICKUP_WINDOW_MS;
      delayMs = assignedAt !== null ? waiting - PICKUP_WINDOW_MS : 0;
    }
  } else if (order.status === 'PICKED_UP') {
    const elapsed = now - (order.picked_up_at ?? order.updated_at);
    const rider = order.rider_id ? getRiderRow(db, order.rider_id) : undefined;
    const etaSeconds = rider ? computeEtaSeconds(order, rider, config) : null;
    reasons.push({
      code: 'RIDER_EN_ROUTE',
      label: 'The rider is on the way',
      detail:
        etaSeconds === null
          ? `Rider ${order.rider_id ?? 'unknown'} picked up the order and is on the way to the customer.`
          : `Rider ${order.rider_id} picked up the order and is on the way. Current ETA is about ${Math.max(1, Math.ceil(etaSeconds / 60))} minute(s).`,
    });
    summary =
      etaSeconds === null
        ? 'The rider picked up the order and is on the way.'
        : `The rider picked up the order and is on the way. ETA is about ${Math.max(1, Math.ceil(etaSeconds / 60))} minute(s).`;
    isLate = elapsed > DELIVERY_WINDOW_MS || (etaSeconds !== null && etaSeconds > 20 * 60);
    delayMs = elapsed - DELIVERY_WINDOW_MS;
  } else if (order.status === 'DELIVERED') {
    reasons.push({
      code: 'DELIVERED',
      label: 'Order delivered',
      detail: `The order was delivered at ${iso(order.delivered_at)}.`,
    });
    summary = 'The order was delivered.';
  } else {
    reasons.push({
      code: 'CANCELLED',
      label: 'Order cancelled',
      detail: `The order was cancelled at ${iso(order.cancelled_at)}. Reason: ${order.cancel_reason ?? 'not given'}.`,
    });
    summary = 'The order was cancelled.';
  }

  if (order.status === 'DELIVERED' || order.status === 'CANCELLED') {
    isLate = false;
    delayMs = 0;
  }

  const primary = reasons[0] ?? {
    code: 'UNKNOWN',
    label: 'Unknown',
    detail: 'No delay reason is available.',
  };
  const delayMinutes = isLate ? mins(delayMs) : 0;

  return {
    order_id: order.id,
    status: order.status,
    is_late: isLate,
    late: isLate,
    age_seconds: Math.max(0, Math.floor((now - order.created_at) / 1000)),
    delay_minutes: delayMinutes,
    primary_reason: primary.code,
    primary_label: primary.label,
    summary,
    reasons,
    checked_at: iso(now)!,
  };
}

export function classifyDelaysForOps(
  db: Db,
  config: AppConfig,
  now: number = Date.now(),
  opts: { lateOnly?: boolean; limit?: number; includeAll?: boolean } = {},
) {
  const statuses = opts.includeAll
    ? "'PLACED','ACCEPTED','READY','PICKED_UP','DELIVERED','CANCELLED'"
    : "'PLACED','ACCEPTED','READY','PICKED_UP'";
  const limit = Math.min(Math.max(opts.limit ?? 500, 1), 2000);
  const rows = db
    .prepare(`SELECT * FROM orders WHERE status IN (${statuses}) ORDER BY created_at DESC LIMIT ?`)
    .all(limit) as OrderRow[];
  let classifications = rows.map((row) => classifyOrderDelay(db, config, row, now));
  if (opts.lateOnly) classifications = classifications.filter((c) => c.is_late);

  const byReason: Record<string, number> = {};
  for (const c of classifications) byReason[c.primary_reason] = (byReason[c.primary_reason] ?? 0) + 1;

  return {
    generated_at: iso(now)!,
    summary: {
      total: classifications.length,
      late: classifications.filter((c) => c.is_late).length,
      by_reason: byReason,
    },
    orders: classifications,
  };
}
