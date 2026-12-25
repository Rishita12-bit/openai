import type { IncomingMessage, ServerResponse } from 'node:http';
import Fastify, { type FastifyError, type FastifyInstance } from 'fastify';
import cors from '@fastify/cors';
import swagger from '@fastify/swagger';
import swaggerUi from '@fastify/swagger-ui';
import type { AppConfig } from './config.js';
import { loadConfig } from './config.js';
import { openAppDatabase } from './db.js';
import { AuthService } from './auth.js';
import { RealtimeHub } from './realtime.js';
import { DispatchWorker } from './worker.js';
import { AppError, errorBody } from './errors.js';
import type { AppContext } from './orders.js';
import { seedAdmin, registerAuthRoutes } from './routes/auth.js';
import { registerEvalRoutes } from './routes/eval.js';
import { registerOrderRoutes } from './routes/orders.js';
import { registerRiderRoutes } from './routes/riders.js';
import { registerPaymentRoutes } from './routes/payments.js';
import { registerSupportRoutes } from './routes/support.js';
import { registerOpsRoutes } from './routes/ops.js';
import { HealthResponse } from './schemas.js';
import { landingHtml } from './landing.js';

export interface BuildAppOptions {
  config?: AppConfig;
  /** Set false to disable request logging. */
  logger?: boolean;
  /** Set false only for tests that want to control the worker manually. */
  startWorker?: boolean;
}

export interface BuiltApp {
  app: FastifyInstance;
  ctx: AppContext;
}

export async function buildApp(options: BuildAppOptions = {}): Promise<BuiltApp> {
  const config = options.config ?? loadConfig();
  const db = openAppDatabase(config);
  const auth = new AuthService(config);
  const hub = new RealtimeHub();

  const useLogger = options.logger !== false && config.logLevel !== 'silent';
  const app = Fastify({
    logger: useLogger ? { level: config.logLevel } : false,
    trustProxy: true,
    bodyLimit: 2 * 1024 * 1024,
  });

  const worker = new DispatchWorker({
    db,
    config,
    hub,
    log: (message, err) => app.log.error({ err }, message),
  });
  const ctx: AppContext = { config, db, auth, hub, worker };

  seedAdmin(ctx);

  await app.register(cors, {
    origin: true,
    methods: ['GET', 'POST', 'OPTIONS'],
    allowedHeaders: [
      'Content-Type',
      'Authorization',
      'Idempotency-Key',
      'X-Signature',
      'Last-Event-ID',
      'Cache-Control',
    ],
    exposedHeaders: ['Idempotency-Replayed'],
    maxAge: 86400,
  });

  // Capture the exact JSON bytes for webhook HMAC verification.
  app.removeAllContentTypeParsers();
  app.addContentTypeParser(
    'application/json',
    { parseAs: 'buffer' },
    (req, body, done) => {
      const raw = (body as Buffer).toString('utf8');
      (req as unknown as { rawBody?: string }).rawBody = raw;
      if (raw.trim() === '') {
        done(null, {});
        return;
      }
      try {
        done(null, JSON.parse(raw));
      } catch {
        done(new AppError(400, 'INVALID_JSON', 'Request body must be valid JSON.'));
      }
    },
  );

  app.setErrorHandler((err: FastifyError | AppError | Error, req, reply) => {
    if (err instanceof AppError) {
      return reply.status(err.statusCode).send(errorBody(err.code, err.message, err.details));
    }

    const anyErr = err as FastifyError & { validation?: Array<Record<string, unknown>>; statusCode?: number };
    if (Array.isArray(anyErr.validation)) {
      const details = anyErr.validation.map((v) => ({
        path: typeof v.instancePath === 'string' ? v.instancePath : '',
        message: typeof v.message === 'string' ? v.message : 'Invalid value.',
        ...(v.params && typeof v.params === 'object' ? { params: v.params } : {}),
      }));
      return reply.status(400).send(errorBody('VALIDATION_ERROR', 'The request is invalid.', details));
    }

    const status = typeof anyErr.statusCode === 'number' ? anyErr.statusCode : 500;
    if (status >= 400 && status < 500) {
      let code = 'BAD_REQUEST';
      if (status === 413) code = 'PAYLOAD_TOO_LARGE';
      else if (status === 415) code = 'UNSUPPORTED_MEDIA_TYPE';
      else if (status === 401) code = 'UNAUTHORIZED';
      else if (status === 403) code = 'FORBIDDEN';
      else if (status === 404) code = 'NOT_FOUND';
      return reply.status(status).send(errorBody(code, anyErr.message || 'The request could not be processed.'));
    }

    req.log.error({ err }, 'Unhandled request error');
    return reply.status(500).send(errorBody('INTERNAL_ERROR', 'Internal server error.'));
  });

  app.setNotFoundHandler((req, reply) => {
    return reply
      .status(404)
      .send(errorBody('NOT_FOUND', `Route ${req.method} ${req.url} was not found.`));
  });

  await app.register(swagger, {
    openapi: {
      openapi: '3.0.3',
      info: {
        title: 'Tomato Dispatch API',
        version: '1.0.0',
        description:
          'Order API, durable async dispatch worker, rider location ingestion, live SSE tracking, signed payment webhook and tool-calling support. All errors use {"error":{"code","message","details"?}}.',
      },
      tags: [
        { name: 'Auth', description: 'JWT registration and login' },
        { name: 'Orders', description: 'Order creation and state machine' },
        { name: 'Riders', description: 'Rider locations, offers and acceptance' },
        { name: 'Payments', description: 'Mock payment provider webhook' },
        { name: 'Tracking', description: 'Server-Sent Events live tracking' },
        { name: 'Support', description: 'AI support with real data tools' },
        { name: 'Ops', description: 'Delay classification for operations (admin)' },
        { name: 'Eval', description: 'Test actors hook, enabled by EVAL_MODE' },
      ],
      components: {
        securitySchemes: {
          bearerAuth: {
            type: 'http',
            scheme: 'bearer',
            bearerFormat: 'JWT',
            description: 'JWT from /api/eval/actors, /api/auth/login or /api/auth/register.',
          },
        },
      },
    },
  });

  await app.register(swaggerUi, {
    routePrefix: '/docs',
    uiConfig: {
      docExpansion: 'list',
      deepLinking: true,
      persistAuthorization: true,
      displayRequestDuration: true,
    },
    staticCSP: true,
  });

  app.get(
    '/openapi.json',
    { schema: { hide: true } },
    async (_req, reply) => reply.type('application/json').send(app.swagger()),
  );

  app.get('/', { schema: { hide: true } }, async (req, reply) => {
    const accept = String(req.headers.accept || '');
    if (accept.includes('text/html')) {
      return reply.type('text/html; charset=utf-8').send(landingHtml());
    }
    return reply.send({
      service: 'tomato-dispatch',
      docs: '/docs',
      openapi: '/openapi.json',
      health: '/health',
    });
  });

  app.get(
    '/health',
    {
      schema: {
        tags: ['Health'],
        summary: 'Liveness and database check',
        response: { 200: HealthResponse },
      },
    },
    async (_req, reply) => {
      db.prepare('SELECT 1').get();
      return reply.send({ ok: true, service: 'tomato-dispatch', time: new Date().toISOString() });
    },
  );

  await registerAuthRoutes(app, ctx);
  await registerEvalRoutes(app, ctx);
  await registerOrderRoutes(app, ctx);
  await registerRiderRoutes(app, ctx);
  await registerPaymentRoutes(app, ctx);
  await registerSupportRoutes(app, ctx);
  await registerOpsRoutes(app, ctx);

  if (options.startWorker !== false) {
    app.addHook('onReady', async () => {
      worker.start();
    });
  }

  app.addHook('onClose', async () => {
    worker.stop();
    hub.closeAll();
    try {
      db.close();
    } catch {
      // The database may already be closed in a test teardown.
    }
  });

  return { app, ctx };
}

// Vercel detects this file as a Fastify entry for a new project. Keep a default
// handler so that entry works when the serverless runtime calls it.
let vercelApp: Promise<BuiltApp> | null = null;

export default async function handler(req: IncomingMessage, res: ServerResponse): Promise<void> {
  // Vercel functions have a read-only project folder. Use the writable /tmp
  // folder when DATABASE_PATH is not set. The data is temporary on serverless.
  if (!process.env.DATABASE_PATH) {
    process.env.DATABASE_PATH = '/tmp/tomato.db';
  }
  try {
    if (!vercelApp) {
      vercelApp = buildApp({ startWorker: true }).catch((err) => {
        vercelApp = null;
        throw err;
      });
    }
    const { app, ctx } = await vercelApp;
    await app.ready();
    ctx.worker.notify();
    app.server.emit('request', req, res);
  } catch {
    if (!res.headersSent) {
      res.statusCode = 500;
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ error: { code: 'STARTUP_FAILED', message: 'The service could not start.' } }));
    }
  }
}
