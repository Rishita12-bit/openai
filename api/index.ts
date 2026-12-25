import type { IncomingMessage, ServerResponse } from 'node:http';
import { buildApp } from '../src/app.js';

// Vercel functions have a read-only project folder. Use the writable /tmp
// folder when DATABASE_PATH is not set. The data is temporary on serverless.
if (!process.env.DATABASE_PATH) {
  process.env.DATABASE_PATH = '/tmp/tomato.db';
}

let built: ReturnType<typeof buildApp> | null = null;

async function getApp() {
  if (!built) {
    built = buildApp({ startWorker: true }).catch((err) => {
      built = null;
      throw err;
    });
  }
  // Keep the dispatch worker enabled. On serverless it ticks only while the
  // function instance is warm, and every request wakes it with notify().
  const { app, ctx } = await built;
  await app.ready();
  ctx.worker.notify();
  return app;
}

export default async function handler(req: IncomingMessage, res: ServerResponse) {
  try {
    const app = await getApp();
    app.server.emit('request', req, res);
  } catch {
    if (!res.headersSent) {
      res.statusCode = 500;
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ error: { code: 'STARTUP_FAILED', message: 'The service could not start.' } }));
    }
  }
}
