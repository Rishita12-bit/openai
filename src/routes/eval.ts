import type { FastifyInstance } from 'fastify';
import type { Static } from '@sinclair/typebox';
import type { AuthUser } from '../auth.js';
import { newId } from '../crypto.js';
import { AppError } from '../errors.js';
import type { AppContext } from '../orders.js';
import { EvalActorsBody, EvalActorsResponse } from '../schemas.js';
import type { Role } from '../types.js';

interface EvalActor {
  id: string;
  role: Role;
  name: string;
  email: string;
  capacity: number | null;
  lat: number | null;
  lng: number | null;
  online: boolean;
}

export async function registerEvalRoutes(app: FastifyInstance, ctx: AppContext): Promise<void> {
  app.post<{ Body: Static<typeof EvalActorsBody> }>(
    '/api/eval/actors',
    {
      schema: {
        tags: ['Eval'],
        summary: 'Create test actors and return their JWT tokens (requires EVAL_MODE)',
        description:
          'Test hook. Disabled when EVAL_MODE=false. Riders are created online at `near` with the given capacity.',
        body: EvalActorsBody,
        response: { 200: EvalActorsResponse },
      },
    },
    async (req, reply) => {
      if (!ctx.config.evalMode) {
        throw new AppError(404, 'EVAL_DISABLED', 'Evaluation endpoints are disabled on this deployment.');
      }
      const body = req.body;
      if (!body || typeof body !== 'object') {
        throw new AppError(400, 'VALIDATION_ERROR', 'Request body must be a JSON object.');
      }
      const riderCount = Number(body.riders ?? 0);
      const restaurantCount = Number(body.restaurants ?? 0);
      const customerCount = Number(body.customers ?? 0);
      const capacity = body.rider_capacity === undefined ? 2 : Number(body.rider_capacity);
      const near = body.near;
      if (
        !Number.isInteger(riderCount) || riderCount < 0 || riderCount > 1000 ||
        !Number.isInteger(restaurantCount) || restaurantCount < 0 || restaurantCount > 1000 ||
        !Number.isInteger(customerCount) || customerCount < 0 || customerCount > 3000
      ) {
        throw new AppError(400, 'VALIDATION_ERROR', 'Actor counts are outside the allowed range.');
      }
      if (!Number.isInteger(capacity) || capacity < 1 || capacity > 20) {
        throw new AppError(400, 'VALIDATION_ERROR', 'rider_capacity must be an integer from 1 to 20.');
      }
      if (!near || !Number.isFinite(near.lat) || !Number.isFinite(near.lng) || near.lat < -90 || near.lat > 90 || near.lng < -180 || near.lng > 180) {
        throw new AppError(400, 'VALIDATION_ERROR', 'near.lat and near.lng must be valid coordinates.');
      }

      const riders: EvalActor[] = [];
      const restaurants: EvalActor[] = [];
      const customers: EvalActor[] = [];

      for (let i = 0; i < riderCount; i++) {
        const id = newId('rid');
        riders.push({
          id,
          role: 'rider',
          name: `Eval Rider ${i + 1}`,
          email: `eval-${id}@tomato.test`,
          capacity,
          lat: near.lat,
          lng: near.lng,
          online: true,
        });
      }
      for (let i = 0; i < restaurantCount; i++) {
        const id = newId('rst');
        restaurants.push({
          id,
          role: 'restaurant',
          name: `Eval Restaurant ${i + 1}`,
          email: `eval-${id}@tomato.test`,
          capacity: null,
          lat: near.lat,
          lng: near.lng,
          online: false,
        });
      }
      for (let i = 0; i < customerCount; i++) {
        const id = newId('cus');
        customers.push({
          id,
          role: 'customer',
          name: `Eval Customer ${i + 1}`,
          email: `eval-${id}@tomato.test`,
          capacity: null,
          lat: null,
          lng: null,
          online: false,
        });
      }

      const all = [...riders, ...restaurants, ...customers];
      // Sign all tokens before the synchronous SQLite transaction.
      const tokens = await Promise.all(
        all.map((actor) =>
          ctx.auth.sign({
            id: actor.id,
            role: actor.role,
            name: actor.name,
            capacity: actor.capacity,
          } satisfies AuthUser),
        ),
      );
      const tokenById = new Map<string, string>();
      all.forEach((actor, i) => tokenById.set(actor.id, tokens[i]));

      const now = Date.now();
      const insertUser = ctx.db.prepare(
        `INSERT INTO users
           (id, role, name, email, password_hash, capacity, lat, lng, is_online, last_seen_at,
            heading, speed_kmh, active_orders, created_at)
         VALUES (?, ?, ?, ?, NULL, ?, ?, ?, ?, ?, NULL, NULL, 0, ?)`,
      );
      const insertGeo = ctx.db.prepare(
        `INSERT OR REPLACE INTO rider_geo (rid, min_lat, max_lat, min_lng, max_lng)
         VALUES (?, ?, ?, ?, ?)`,
      );

      const tx = ctx.db.transaction(() => {
        for (const actor of riders) {
          const info = insertUser.run(
            actor.id, actor.role, actor.name, actor.email, actor.capacity,
            actor.lat, actor.lng, 1, now, now,
          );
          insertGeo.run(Number(info.lastInsertRowid), actor.lat, actor.lat, actor.lng, actor.lng);
        }
        for (const actor of [...restaurants, ...customers]) {
          insertUser.run(
            actor.id, actor.role, actor.name, actor.email, null,
            actor.lat, actor.lng, 0, null, now,
          );
        }
      });
      tx.immediate();

      return reply.code(200).send({
        riders: riders.map((r) => ({
          id: r.id,
          token: tokenById.get(r.id)!,
          capacity: r.capacity!,
        })),
        restaurants: restaurants.map((r) => ({ id: r.id, token: tokenById.get(r.id)! })),
        customers: customers.map((c) => ({ id: c.id, token: tokenById.get(c.id)! })),
      });
    },
  );
}
