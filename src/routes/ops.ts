import type { FastifyInstance } from 'fastify';
import type { Static } from '@sinclair/typebox';
import type { AppContext } from '../orders.js';
import { classifyDelaysForOps } from '../delay.js';
import { AppError } from '../errors.js';
import { OpsClassifyBody, OpsDelaysQuery } from '../schemas.js';
import { classifyOrderDelay } from '../delay.js';
import { getOrderRow } from '../serializers.js';
import { iso } from '../serializers.js';
import { truthy } from './helpers.js';
import type { OrderRow } from '../types.js';

export async function registerOpsRoutes(app: FastifyInstance, ctx: AppContext): Promise<void> {
  app.get<{ Querystring: Static<typeof OpsDelaysQuery> }>(
    '/api/ops/delays',
    {
      schema: {
        tags: ['Ops'],
        summary: 'Classify delay reasons for active orders (admin only)',
        querystring: OpsDelaysQuery,
        security: [{ bearerAuth: [] }],
      },
    },
    async (req, reply) => {
      await ctx.auth.authenticate(req, { roles: ['admin'] });
      const lateOnly = truthy(req.query?.late_only);
      const includeAll = truthy(req.query?.include_all);
      const parsedLimit = Number(req.query?.limit ?? 500);
      const limit = Number.isFinite(parsedLimit) ? Math.trunc(parsedLimit) : 500;
      return reply.code(200).send(
        classifyDelaysForOps(ctx.db, ctx.config, Date.now(), {
          lateOnly,
          includeAll,
          limit,
        }),
      );
    },
  );

  app.post<{ Body: Static<typeof OpsClassifyBody> }>(
    '/api/ops/delays/classify',
    {
      schema: {
        tags: ['Ops'],
        summary: 'Classify delay reasons, optionally for specific orders (admin only)',
        body: OpsClassifyBody,
        security: [{ bearerAuth: [] }],
      },
    },
    async (req, reply) => {
      await ctx.auth.authenticate(req, { roles: ['admin'] });
      const now = Date.now();
      const body = req.body ?? {};
      const ids = Array.isArray(body.order_ids) ? body.order_ids.filter((id): id is string => typeof id === 'string') : null;
      if (!ids) {
        const result = classifyDelaysForOps(ctx.db, ctx.config, now, {
          lateOnly: body.late_only === true,
          limit: 500,
        });
        return reply.code(200).send(result);
      }

      let orders: OrderRow[] = [];
      for (const id of ids.slice(0, 500)) {
        const row = getOrderRow(ctx.db, id);
        if (row) orders.push(row);
      }
      let classifications = orders.map((row) => classifyOrderDelay(ctx.db, ctx.config, row, now));
      if (body.late_only === true) classifications = classifications.filter((c) => c.is_late);
      const byReason: Record<string, number> = {};
      for (const c of classifications) byReason[c.primary_reason] = (byReason[c.primary_reason] ?? 0) + 1;
      return reply.code(200).send({
        generated_at: iso(now)!,
        summary: {
          total: classifications.length,
          late: classifications.filter((c) => c.is_late).length,
          by_reason: byReason,
        },
        orders: classifications,
      });
    },
  );
}
