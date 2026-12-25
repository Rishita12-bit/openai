import type { AuthUser } from './auth.js';
import { classifyOrderDelay, type DelayClassification } from './delay.js';
import { getOrderRow, getRiderRow, isRiderFresh, iso, serializeOrder } from './serializers.js';
import type { AppContext } from './orders.js';
import { computeEtaSeconds } from './tracking.js';
import { roundEta } from './geo.js';
import { AppError } from './errors.js';
import type { OrderRow, UserRow } from './types.js';

export type SupportIntent = 'where_is_my_order' | 'why_is_it_late';

interface ToolCall {
  tool: string;
  arguments: Record<string, unknown>;
  result: unknown;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function detectIntent(question: string): SupportIntent {
  const q = question.toLowerCase();
  if (/(why|late|delay|delayed|slow|taking so long|reason)/.test(q)) return 'why_is_it_late';
  return 'where_is_my_order';
}

function extractOrderIdFromText(text: string): string | undefined {
  const match = text.match(/\bord_[A-Za-z0-9_-]+\b/);
  return match?.[0];
}

function canViewOrder(order: OrderRow, user: AuthUser): boolean {
  if (user.role === 'admin') return true;
  if (user.role === 'customer') return order.customer_id === user.id;
  if (user.role === 'restaurant') return order.restaurant_id === user.id;
  if (user.role === 'rider') return order.rider_id === user.id;
  return false;
}

const ACTIVE_FIRST = `CASE WHEN status IN ('DELIVERED', 'CANCELLED') THEN 1 ELSE 0 END`;

function latestOrderForUser(db: AppContext['db'], user: AuthUser): OrderRow | undefined {
  if (user.role === 'customer') {
    return db
      .prepare(`SELECT * FROM orders WHERE customer_id = ? ORDER BY ${ACTIVE_FIRST}, created_at DESC LIMIT 1`)
      .get(user.id) as OrderRow | undefined;
  }
  if (user.role === 'restaurant') {
    return db
      .prepare(`SELECT * FROM orders WHERE restaurant_id = ? ORDER BY ${ACTIVE_FIRST}, created_at DESC LIMIT 1`)
      .get(user.id) as OrderRow | undefined;
  }
  if (user.role === 'rider') {
    return db
      .prepare(`SELECT * FROM orders WHERE rider_id = ? ORDER BY ${ACTIVE_FIRST}, created_at DESC LIMIT 1`)
      .get(user.id) as OrderRow | undefined;
  }
  return db
    .prepare(`SELECT * FROM orders ORDER BY ${ACTIVE_FIRST}, created_at DESC LIMIT 1`)
    .get() as OrderRow | undefined;
}

function formatEta(etaSeconds: number | null): string {
  if (etaSeconds === null) return 'The ETA is not available yet.';
  if (etaSeconds < 60) return `The ETA is less than a minute (${etaSeconds} seconds).`;
  return `The ETA is about ${Math.max(1, Math.ceil(etaSeconds / 60))} minute(s) (${etaSeconds} seconds).`;
}

export interface SupportResult {
  answer: string;
  intent: SupportIntent;
  order_id: string | null;
  status: string | null;
  order: ReturnType<typeof serializeOrder> | null;
  rider: Record<string, unknown> | null;
  rider_location: Record<string, unknown> | null;
  eta_seconds: number | null;
  eta_minutes: number | null;
  eta_at: string | null;
  late: boolean | null;
  classification: DelayClassification | null;
  delay_reasons: DelayClassification['reasons'];
  tools_used: string[];
  tool_calls: ToolCall[];
}

export function answerSupportQuestion(
  ctx: AppContext,
  user: AuthUser,
  rawBody: unknown,
): SupportResult {
  if (!isRecord(rawBody)) {
    throw new AppError(400, 'VALIDATION_ERROR', 'Request body must be a JSON object.');
  }
  const rawQuestion = rawBody.question ?? rawBody.message ?? rawBody.query ?? rawBody.text ?? rawBody.prompt;
  if (typeof rawQuestion !== 'string' || rawQuestion.trim() === '') {
    throw new AppError(400, 'VALIDATION_ERROR', 'question is required.');
  }
  const question = rawQuestion.trim().slice(0, 2000);
  const rawOrderId = rawBody.order_id ?? rawBody.orderId ?? rawBody.orderID;
  let explicitOrderId = typeof rawOrderId === 'string' && rawOrderId.trim() !== '' ? rawOrderId.trim() : undefined;
  if (!explicitOrderId) explicitOrderId = extractOrderIdFromText(question);

  const { db, config } = ctx;
  const now = Date.now();
  const intent = detectIntent(question);

  let order: OrderRow | undefined;
  if (explicitOrderId) {
    order = getOrderRow(db, explicitOrderId);
    if (!order) throw new AppError(404, 'ORDER_NOT_FOUND', 'The order does not exist.');
    if (!canViewOrder(order, user)) {
      throw new AppError(403, 'FORBIDDEN', 'You are not allowed to view this order.');
    }
  } else {
    order = latestOrderForUser(db, user);
  }

  const toolCalls: ToolCall[] = [];
  if (!order) {
    const answer =
      user.role === 'customer'
        ? 'I could not find an order on your account, so I cannot give you a status. Please place an order first.'
        : 'I could not find an order to check, so I cannot give a status.';
    return {
      answer,
      intent,
      order_id: null,
      status: null,
      order: null,
      rider: null,
      rider_location: null,
      eta_seconds: null,
      eta_minutes: null,
      eta_at: null,
      late: null,
      classification: null,
      delay_reasons: [],
      tools_used: [],
      tool_calls: [],
    };
  }

  const orderId = order.id;
  const orderStatus = order.status;

  // Tool 1: read the real order status.
  const statusToolResult = {
    order_id: order.id,
    status: order.status,
    payment_status: order.payment_status,
    restaurant_id: order.restaurant_id,
    rider_id: order.rider_id,
    dispatch_status: order.dispatch_status,
    created_at: order.created_at,
    accepted_at: order.accepted_at,
    ready_at: order.ready_at,
    picked_up_at: order.picked_up_at,
    delivered_at: order.delivered_at,
    cancelled_at: order.cancelled_at,
    cancel_reason: order.cancel_reason,
  };
  toolCalls.push({
    tool: 'get_order_status',
    arguments: { order_id: orderId },
    result: statusToolResult,
  });

  // Tool 2: read the rider's latest stored location.
  const rider: UserRow | undefined = order.rider_id ? getRiderRow(db, order.rider_id) : undefined;
  const riderOnline = rider ? isRiderFresh(rider, config, now) : false;
  const riderLocation =
    rider && rider.lat !== null && rider.lng !== null
      ? {
          lat: rider.lat,
          lng: rider.lng,
          heading: rider.heading,
          speed_kmh: rider.speed_kmh,
          last_seen_at: iso(rider.last_seen_at),
          online: riderOnline,
        }
      : null;
  const riderToolResult = {
    order_id: orderId,
    rider_id: order.rider_id,
    online: rider ? riderOnline : null,
    location: riderLocation,
  };
  toolCalls.push({
    tool: 'get_rider_location',
    arguments: { order_id: orderId },
    result: riderToolResult,
  });

  // Tool 3: classify the current delay/lateness reasons from real timestamps.
  const classification = classifyOrderDelay(db, config, order, now);
  toolCalls.push({
    tool: 'classify_delay_reason',
    arguments: { order_id: orderId },
    result: classification,
  });

  const etaSecondsRaw = rider ? computeEtaSeconds(order, rider, config) : null;
  const etas = etaSecondsRaw === null ? null : roundEta(etaSecondsRaw, now);

  let answer: string;
  if (intent === 'why_is_it_late') {
    if (order.status === 'DELIVERED') {
      answer = `Order ${orderId} is DELIVERED, so it is not late. ${classification.reasons[0]?.detail ?? ''}`.trim();
    } else if (order.status === 'CANCELLED') {
      answer = `Order ${orderId} is CANCELLED, so it is no longer being delivered. ${classification.reasons[0]?.detail ?? ''}`.trim();
    } else if (classification.is_late) {
      const detail = classification.reasons.map((r) => r.detail).join(' ');
      answer = `Order ${orderId} is late. Status: ${orderStatus}. Main reason: ${classification.primary_label.toLowerCase()}. ${detail}`.trim();
    } else {
      const detail = classification.reasons.map((r) => r.detail).join(' ');
      answer = `Order ${orderId} is not past its target time yet. Status: ${orderStatus}. Current reason: ${classification.primary_label.toLowerCase()}. ${detail}`.trim();
    }
    if (rider && etas && (order.status === 'READY' || order.status === 'PICKED_UP')) {
      answer += ` ${formatEta(etas.eta_seconds)}`;
    }
  } else {
    // where_is_my_order
    if (orderStatus === 'PLACED') {
      answer =
        order.payment_status === 'PAID'
          ? `Order ${orderId} is PLACED. Payment is complete, and we are waiting for the restaurant to accept it.`
          : `Order ${orderId} is PLACED. Payment has not completed yet, so the restaurant cannot accept it.`;
    } else if (orderStatus === 'ACCEPTED') {
      answer = `Order ${orderId} is ACCEPTED. The restaurant is preparing your food.`;
    } else if (orderStatus === 'READY') {
      if (!order.rider_id) {
        answer = `Order ${orderId} is READY. The food is ready, and we are still finding a rider for it.`;
      } else {
        answer = `Order ${orderId} is READY. Rider ${order.rider_id} accepted the order and is heading to the restaurant for pickup.`;
        if (riderLocation) {
          answer += ` The rider is at latitude ${riderLocation.lat}, longitude ${riderLocation.lng}.`;
        }
        answer += ` ${formatEta(etas?.eta_seconds ?? null)}`;
      }
    } else if (orderStatus === 'PICKED_UP') {
      answer = `Order ${orderId} is PICKED_UP. Rider ${order.rider_id} picked up your food and is on the way.`;
      if (riderLocation) {
        answer += ` The rider is at latitude ${riderLocation.lat}, longitude ${riderLocation.lng}.`;
      }
      answer += ` ${formatEta(etas?.eta_seconds ?? null)}`;
    } else if (orderStatus === 'DELIVERED') {
      answer = `Order ${orderId} is DELIVERED. It was delivered at ${new Date(order.delivered_at ?? order.updated_at).toISOString()}.`;
    } else {
      answer = `Order ${orderId} is CANCELLED. Reason: ${order.cancel_reason ?? 'not given'}.`;
    }
  }

  return {
    answer,
    intent,
    order_id: orderId,
    status: orderStatus,
    order: serializeOrder(order),
    rider: rider
      ? {
          id: rider.id,
          online: riderOnline,
          capacity: rider.capacity,
          active_orders: rider.active_orders,
          last_seen_at: iso(rider.last_seen_at),
        }
      : null,
    rider_location: riderLocation,
    eta_seconds: etas?.eta_seconds ?? null,
    eta_minutes: etas?.eta_minutes ?? null,
    eta_at: etas?.eta_at ?? null,
    late: classification.is_late,
    classification,
    delay_reasons: classification.reasons,
    tools_used: toolCalls.map((c) => c.tool),
    tool_calls: toolCalls,
  };
}
