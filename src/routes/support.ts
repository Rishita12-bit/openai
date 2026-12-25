import type { FastifyInstance } from 'fastify';
import type { Static } from '@sinclair/typebox';
import type { AppContext } from '../orders.js';
import { SupportBody, SupportResponse } from '../schemas.js';
import { answerSupportQuestion } from '../support.js';

export async function registerSupportRoutes(app: FastifyInstance, ctx: AppContext): Promise<void> {
  app.post<{ Body: Static<typeof SupportBody> }>(
    '/api/support/ask',
    {
      schema: {
        tags: ['Support'],
        summary: 'Answer "where is my order?" or "why is it late?" using real order data',
        description:
          'Runs read-only tools against the order database (status, rider location, delay classification) and builds the answer from their results. It never invents a status. The response includes the tool_calls trace and structured delay reasons.',
        body: SupportBody,
        response: { 200: SupportResponse },
        security: [{ bearerAuth: [] }],
      },
    },
    async (req, reply) => {
      const user = await ctx.auth.authenticate(req);
      const result = answerSupportQuestion(ctx, user, req.body);
      return reply.code(200).send(result);
    },
  );
}
