import type { FastifyInstance } from 'fastify';
import type { Static } from '@sinclair/typebox';
import type { AppContext } from '../orders.js';
import { processPaymentWebhook } from '../payments.js';
import { WebhookBody, WebhookResponse } from '../schemas.js';

export async function registerPaymentRoutes(app: FastifyInstance, ctx: AppContext): Promise<void> {
  app.post<{ Body: Static<typeof WebhookBody> }>(
    '/api/payments/webhook',
    {
      schema: {
        tags: ['Payments'],
        summary: 'Signed mock payment provider webhook',
        description:
          'Header X-Signature: t=<unix seconds>,v1=<hex HMAC-SHA256(secret, "<t>.<raw body>")>. Events are processed once by event id. A successful payment is required before a restaurant can accept the order.',
        body: WebhookBody,
        response: { 200: WebhookResponse },
      },
    },
    async (req, reply) => {
      const rawBody = (req as unknown as { rawBody?: string }).rawBody ?? '';
      const result = processPaymentWebhook(
        ctx,
        rawBody,
        req.body,
        req.headers['x-signature'],
      );
      return reply.code(200).send(result);
    },
  );
}
