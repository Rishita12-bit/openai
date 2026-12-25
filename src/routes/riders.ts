import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { Static } from '@sinclair/typebox';
import type { AuthUser } from '../auth.js';
import { acceptOffer, publishOrderRefresh } from '../dispatch.js';
import { AppError } from '../errors.js';
import { isValidLatLng } from '../geo.js';
import type { AppContext } from '../orders.js';
import {
  AcceptOfferResponse,
  IdParam,
  OffersResponse,
  RiderLocationBody,
  RiderLocationResponse,
  RiderOfferParams,
  RiderProfileResponse,
} from '../schemas.js';
import {
  getRiderRow,
  isRiderFresh,
  iso,
  serializeOfferView,
  serializeOrder,
  serializeRiderPublic,
} from '../serializers.js';
import type { OfferRow, UserRow } from '../types.js';

async function authenticateRiderOrAdmin(
  req: FastifyRequest,
  ctx: AppContext,
  riderId: string,
): Promise<AuthUser> {
  const user = await ctx.auth.authenticate(req);
  if (user.role === 'admin') return user;
  if (user.role !== 'rider' || user.id !== riderId) {
    throw new AppError(403, 'FORBIDDEN', 'A rider can only act on their own account.');
  }
  return user;
}

export async function registerRiderRoutes(app: FastifyInstance, ctx: AppContext): Promise<void> {
  app.post<{ Params: Static<typeof IdParam>; Body: Static<typeof RiderLocationBody> }>(
    '/api/riders/:id/location',
    {
      schema: {
        tags: ['Riders'],
        summary: 'Ingest a rider location ping (every 5 seconds in production)',
        description:
          'Updates the rider latest position in the SQLite R*Tree geospatial index and marks the rider online. Riders with no ping for RIDER_OFFLINE_SECONDS (default 60) are marked offline by the worker.',
        params: IdParam,
        body: RiderLocationBody,
        response: { 200: RiderLocationResponse },
        security: [{ bearerAuth: [] }],
      },
    },
    async (req, reply) => {
      await authenticateRiderOrAdmin(req, ctx, req.params.id);
      const body = req.body;
      if (!body || !isValidLatLng(Number(body.lat), Number(body.lng))) {
        throw new AppError(400, 'VALIDATION_ERROR', 'lat and lng must be valid coordinates.');
      }
      const lat = Number(body.lat);
      const lng = Number(body.lng);
      const heading = body.heading === undefined ? undefined : Number(body.heading);
      const speed = body.speed_kmh === undefined ? undefined : Number(body.speed_kmh);
      if (heading !== undefined && (!Number.isFinite(heading) || heading < -360 || heading > 360)) {
        throw new AppError(400, 'VALIDATION_ERROR', 'heading must be between -360 and 360.');
      }
      if (speed !== undefined && (!Number.isFinite(speed) || speed < 0 || speed > 200)) {
        throw new AppError(400, 'VALIDATION_ERROR', 'speed_kmh must be between 0 and 200.');
      }

      const now = Date.now();
      const tx = ctx.db.transaction(() => {
        const rider = getRiderRow(ctx.db, req.params.id);
        if (!rider) throw new AppError(404, 'RIDER_NOT_FOUND', 'The rider does not exist.');
        const geo = ctx.db.prepare('SELECT rowid AS geo_id FROM users WHERE id = ?').get(req.params.id) as {
          geo_id: number;
        };
        ctx.db
          .prepare(
            `UPDATE users
                SET lat = ?, lng = ?, heading = COALESCE(?, heading), speed_kmh = COALESCE(?, speed_kmh),
                    is_online = 1, last_seen_at = ?
              WHERE id = ? AND role = 'rider'`,
          )
          .run(lat, lng, heading ?? null, speed ?? null, now, req.params.id);
        ctx.db
          .prepare(
            `INSERT OR REPLACE INTO rider_geo (rid, min_lat, max_lat, min_lng, max_lng)
             VALUES (?, ?, ?, ?, ?)`,
          )
          .run(geo.geo_id, lat, lat, lng, lng);
      });
      tx.immediate();

      // Refresh tracking for any active deliveries this rider is assigned to.
      const activeOrders = ctx.db
        .prepare("SELECT id FROM orders WHERE rider_id = ? AND status IN ('READY', 'PICKED_UP')")
        .all(req.params.id) as Array<{ id: string }>;
      for (const row of activeOrders) {
        publishOrderRefresh(ctx.db, ctx.config, ctx.hub, row.id, 'rider_location', now);
      }
      ctx.worker.notify();

      const updated = getRiderRow(ctx.db, req.params.id) as UserRow;
      return reply.code(200).send({
        rider_id: updated.id,
        lat: updated.lat!,
        lng: updated.lng!,
        heading: updated.heading,
        speed_kmh: updated.speed_kmh,
        online: true,
        last_seen_at: iso(now)!,
        active_orders: updated.active_orders,
        capacity: updated.capacity ?? 0,
      });
    },
  );

  app.get<{ Params: Static<typeof IdParam> }>(
    '/api/riders/:id/offers',
    {
      schema: {
        tags: ['Riders'],
        summary: 'List the rider current pending offers',
        params: IdParam,
        response: { 200: OffersResponse },
        security: [{ bearerAuth: [] }],
      },
    },
    async (req, reply) => {
      await authenticateRiderOrAdmin(req, ctx, req.params.id);
      const rider = getRiderRow(ctx.db, req.params.id);
      if (!rider) throw new AppError(404, 'RIDER_NOT_FOUND', 'The rider does not exist.');
      const now = Date.now();
      if (!isRiderFresh(rider, ctx.config, now)) {
        return reply.code(200).send({ offers: [] });
      }
      const offers = ctx.db
        .prepare(
          `SELECT o.*
             FROM offers o
             JOIN orders ord ON ord.id = o.order_id
            WHERE o.rider_id = ? AND o.status = 'pending' AND o.expires_at > ?
              AND ord.status = 'READY' AND ord.rider_id IS NULL
            ORDER BY o.created_at ASC`,
        )
        .all(req.params.id, now) as OfferRow[];
      return reply.code(200).send({ offers: offers.map(serializeOfferView) });
    },
  );

  app.post<{ Params: Static<typeof RiderOfferParams> }>(
    '/api/riders/:id/offers/:offerId/accept',
    {
      schema: {
        tags: ['Riders'],
        summary: 'Accept an offer atomically, respecting rider capacity',
        description:
          'Returns the assigned order at the top level (and also under `order`). One order can only be accepted by one rider, and a rider can never exceed capacity.',
        params: RiderOfferParams,
        response: { 200: AcceptOfferResponse },
        security: [{ bearerAuth: [] }],
      },
    },
    async (req, reply) => {
      await authenticateRiderOrAdmin(req, ctx, req.params.id);
      const now = Date.now();
      const outcome = acceptOffer(ctx.db, ctx.config, req.params.id, req.params.offerId, now);
      if (!outcome.ok) {
        if (outcome.changedOrderId) {
          publishOrderRefresh(ctx.db, ctx.config, ctx.hub, outcome.changedOrderId, 'order_update', now);
          ctx.worker.notify();
        }
        throw outcome.error;
      }
      publishOrderRefresh(ctx.db, ctx.config, ctx.hub, outcome.order.id, 'order_update', now);
      ctx.worker.notify();
      const view = serializeOrder(outcome.order);
      return reply.code(200).send({
        ...view,
        accepted: true,
        offer_id: outcome.offer.id,
        order: view,
      });
    },
  );

  app.get<{ Params: Static<typeof IdParam> }>(
    '/api/riders/:id',
    {
      schema: {
        tags: ['Riders'],
        summary: 'Get rider online state, capacity usage and latest location',
        params: IdParam,
        response: { 200: RiderProfileResponse },
        security: [{ bearerAuth: [] }],
      },
    },
    async (req, reply) => {
      await ctx.auth.authenticate(req);
      const rider = getRiderRow(ctx.db, req.params.id);
      if (!rider) throw new AppError(404, 'RIDER_NOT_FOUND', 'The rider does not exist.');
      return reply.code(200).send(serializeRiderPublic(rider, ctx.config, Date.now()));
    },
  );
}
