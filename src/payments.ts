import { createHmac, timingSafeEqual } from 'node:crypto';
import type { AppContext } from './orders.js';
import { publishOrderRefresh } from './dispatch.js';
import { AppError } from './errors.js';
import { getOrderRow } from './serializers.js';

export interface WebhookResult {
  received: true;
  event_id: string;
  type: string;
  order_id: string | null;
  payment_status: string | null;
  duplicate: boolean;
  ignored?: boolean;
}

function verifySignature(
  secret: string,
  header: string | undefined,
  rawBody: string,
  toleranceSeconds: number,
  nowMs: number,
): void {
  const invalid = () => new AppError(401, 'INVALID_SIGNATURE', 'The webhook signature is invalid.');
  if (!header) throw invalid();

  let timestamp: string | undefined;
  const signatures: string[] = [];
  for (const part of header.split(',')) {
    const idx = part.indexOf('=');
    if (idx <= 0) continue;
    const key = part.slice(0, idx).trim();
    const value = part.slice(idx + 1).trim();
    if (key === 't') timestamp = value;
    else if (key === 'v1') signatures.push(value);
  }
  if (!timestamp || !/^\d+$/.test(timestamp) || signatures.length === 0) throw invalid();

  if (toleranceSeconds > 0) {
    const ts = Number(timestamp);
    if (!Number.isFinite(ts) || Math.abs(nowMs / 1000 - ts) > toleranceSeconds) {
      throw new AppError(401, 'SIGNATURE_TIMESTAMP_OUT_OF_RANGE', 'The webhook timestamp is too old or too far in the future.');
    }
  }

  const expected = createHmac('sha256', secret).update(`${timestamp}.${rawBody}`).digest();
  for (const candidate of signatures) {
    if (!/^[0-9a-fA-F]+$/.test(candidate) || candidate.length % 2 !== 0) continue;
    const provided = Buffer.from(candidate, 'hex');
    if (provided.length === expected.length && timingSafeEqual(provided, expected)) return;
  }
  throw invalid();
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function numericAmount(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value) && value >= 0) return value;
  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = Number(value);
    if (Number.isFinite(parsed) && parsed >= 0) return parsed;
  }
  return undefined;
}

export function processPaymentWebhook(
  ctx: AppContext,
  rawBody: string,
  parsedBody: unknown,
  signatureHeader: string | string[] | undefined,
): WebhookResult {
  const now = Date.now();
  const header = Array.isArray(signatureHeader) ? signatureHeader.join(',') : signatureHeader;
  verifySignature(ctx.config.webhookSecret, header, rawBody, ctx.config.webhookToleranceSeconds, now);

  if (!isRecord(parsedBody)) {
    throw new AppError(400, 'VALIDATION_ERROR', 'Webhook body must be a JSON object.');
  }
  const eventId = typeof parsedBody.id === 'string' ? parsedBody.id.trim() : '';
  const type = typeof parsedBody.type === 'string' ? parsedBody.type.trim() : '';
  if (!eventId || eventId.length > 200) {
    throw new AppError(400, 'VALIDATION_ERROR', 'Webhook id is required.');
  }
  if (!type) throw new AppError(400, 'VALIDATION_ERROR', 'Webhook type is required.');

  let orderId: string | null = null;
  let amount: number | undefined;
  if (type === 'payment.succeeded') {
    const data = parsedBody.data;
    if (!isRecord(data)) {
      throw new AppError(400, 'VALIDATION_ERROR', 'payment.succeeded requires a data object.');
    }
    orderId = typeof data.order_id === 'string' ? data.order_id.trim() : '';
    if (!orderId) throw new AppError(400, 'VALIDATION_ERROR', 'data.order_id is required.');
    amount = numericAmount(data.amount);
    if (amount === undefined) {
      throw new AppError(400, 'VALIDATION_ERROR', 'data.amount must be a non-negative number.');
    }
  } else if (isRecord(parsedBody.data) && typeof parsedBody.data.order_id === 'string') {
    orderId = parsedBody.data.order_id;
  }

  const { db, config, hub } = ctx;

  interface TxResult {
    result: WebhookResult;
    newlyPaidOrderId: string | null;
  }

  const tx = db.transaction((): TxResult => {
    const seen = db.prepare('SELECT * FROM webhook_events WHERE id = ?').get(eventId) as
      | { id: string; order_id: string | null }
      | undefined;
    if (seen) {
      let paymentStatus: string | null = null;
      if (seen.order_id) {
        const order = getOrderRow(db, seen.order_id);
        paymentStatus = order?.payment_status ?? null;
      }
      return {
        result: {
          received: true,
          event_id: eventId,
          type,
          order_id: seen.order_id,
          payment_status: paymentStatus,
          duplicate: true,
        },
        newlyPaidOrderId: null,
      };
    }

    if (type !== 'payment.succeeded') {
      db.prepare(
        'INSERT INTO webhook_events (id, type, order_id, received_at) VALUES (?, ?, ?, ?)',
      ).run(eventId, type, orderId, now);
      return {
        result: {
          received: true,
          event_id: eventId,
          type,
          order_id: orderId,
          payment_status: orderId ? (getOrderRow(db, orderId)?.payment_status ?? null) : null,
          duplicate: false,
          ignored: true,
        },
        newlyPaidOrderId: null,
      };
    }

    const order = getOrderRow(db, orderId!);
    if (!order) throw new AppError(404, 'ORDER_NOT_FOUND', 'The order in the webhook does not exist.');

    db.prepare(
      'INSERT INTO webhook_events (id, type, order_id, received_at) VALUES (?, ?, ?, ?)',
    ).run(eventId, type, order.id, now);

    const alreadyPaid = order.payment_status === 'PAID';
    if (!alreadyPaid) {
      db.prepare(
        `UPDATE orders
            SET payment_status = 'PAID', payment_amount = ?, paid_at = ?, updated_at = ?
          WHERE id = ? AND payment_status = 'PENDING'`,
      ).run(amount!, now, now, order.id);
    }

    const updated = getOrderRow(db, order.id)!;
    return {
      result: {
        received: true,
        event_id: eventId,
        type,
        order_id: order.id,
        payment_status: updated.payment_status,
        duplicate: alreadyPaid,
      },
      newlyPaidOrderId: alreadyPaid ? null : order.id,
    };
  });

  const txResult = tx.immediate();
  if (txResult.newlyPaidOrderId) {
    publishOrderRefresh(db, config, hub, txResult.newlyPaidOrderId, 'order_update', now);
  }
  return txResult.result;
}
