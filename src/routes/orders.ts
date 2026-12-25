import type { FastifyInstance } from 'fastify';
import type { Static } from '@sinclair/typebox';
import { buildTrackingPayload } from '../tracking.js';
import { createOrder, transitionOrder, type AppContext } from '../orders.js';
import { serializeOrder } from '../serializers.js';
import {
  CreateOrderBody,
  OrderParams,
  OrderSchema,
  TrackQuery,
  UpdateOrderStatusBody,
} from '../schemas.js';
import { requireVisibleOrder } from './helpers.js';

const IdempotencyHeaders = {
  type: 'object',
  properties: {
    'idempotency-key': { type: 'string', description: 'Unique key per customer for safe order retries.' },
  },
  additionalProperties: true,
} as const;

export async function registerOrderRoutes(app: FastifyInstance, ctx: AppContext): Promise<void> {
  app.post<{ Body: Static<typeof CreateOrderBody> }>(
    '/api/orders',
    {
      schema: {
        tags: ['Orders'],
        summary: 'Create an order (requires Idempotency-Key header)',
        description:
          'Creates a PLACED order with payment_status PENDING. The same customer and Idempotency-Key returns the same order. A different body with the same key returns 409.',
        headers: IdempotencyHeaders,
        body: CreateOrderBody,
        response: { 201: OrderSchema },
        security: [{ bearerAuth: [] }],
      },
    },
    async (req, reply) => {
      const user = await ctx.auth.authenticate(req, { roles: ['customer'] });
      const rawHeader = req.headers['idempotency-key'];
      const key = Array.isArray(rawHeader) ? rawHeader[0] : rawHeader;
      const result = createOrder(ctx, user, key, req.body);
      reply.header('Idempotency-Replayed', result.replayed ? 'true' : 'false');
      return reply.code(result.replayed ? 200 : 201).send(result.order);
    },
  );

  app.get<{ Params: Static<typeof OrderParams> }>(
    '/api/orders/:id',
    {
      schema: {
        tags: ['Orders'],
        summary: 'Get an order with its current status and total',
        params: OrderParams,
        response: { 200: OrderSchema },
        security: [{ bearerAuth: [] }],
      },
    },
    async (req, reply) => {
      const user = await ctx.auth.authenticate(req);
      const order = requireVisibleOrder(ctx, req.params.id, user);
      return reply.code(200).send(serializeOrder(order));
    },
  );

  app.post<{ Params: Static<typeof OrderParams>; Body: Static<typeof UpdateOrderStatusBody> }>(
    '/api/orders/:id/status',
    {
      schema: {
        tags: ['Orders'],
        summary: 'Move an order through the state machine',
        description:
          'PLACED → ACCEPTED → READY → PICKED_UP → DELIVERED. ACCEPTED requires successful payment. Cancellation rules are in the README.',
        params: OrderParams,
        body: UpdateOrderStatusBody,
        response: { 200: OrderSchema },
        security: [{ bearerAuth: [] }],
      },
    },
    async (req, reply) => {
      const user = await ctx.auth.authenticate(req);
      const body = req.body;
      const reason = body?.reason ?? body?.cancel_reason;
      const order = transitionOrder(ctx, user, req.params.id, body?.status, reason);
      return reply.code(200).send(order);
    },
  );

  app.get<{ Params: Static<typeof OrderParams>; Querystring: Static<typeof TrackQuery> }>(
    '/api/orders/:id/track',
    {
      schema: {
        tags: ['Tracking'],
        summary: 'Subscribe to live order tracking with Server-Sent Events',
        description:
          'Returns text/event-stream. Each unnamed SSE message is one JSON object with type snapshot, order_update or rider_location, the order, rider_location, and ETA fields. Send the JWT in Authorization or, for EventSource, in the token query parameter.',
        params: OrderParams,
        querystring: TrackQuery,
        security: [{ bearerAuth: [] }],
      },
    },
    async (req, reply) => {
      const user = await ctx.auth.authenticate(req, { allowQueryToken: true });
      const order = requireVisibleOrder(ctx, req.params.id, user);
      const payload = buildTrackingPayload(ctx.db, ctx.config, order, 'snapshot', Date.now());
      if (!payload) {
        return reply.code(404).send({
          error: { code: 'ORDER_NOT_FOUND', message: 'The order does not exist.' },
        });
      }
      reply.hijack();
      ctx.hub.subscribe(order.id, req.raw, reply.raw, payload);
    },
  );
}
