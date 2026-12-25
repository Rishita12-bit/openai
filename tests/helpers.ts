import { createHmac, randomUUID } from 'node:crypto';
import type { FastifyInstance, InjectOptions, LightMyRequestResponse } from 'fastify';
import { buildApp } from '../src/app.js';
import { loadConfig, type AppConfig } from '../src/config.js';
import type { AppContext } from '../src/orders.js';

export const TEST_WEBHOOK_SECRET = 'whsec_aiopen_r2_test';
export const NEAR = { lat: 12.9716, lng: 77.5946 };

export function testConfig(overrides: Record<string, string> = {}): AppConfig {
  return loadConfig({
    DATABASE_PATH: ':memory:',
    LOG_LEVEL: 'silent',
    EVAL_MODE: 'true',
    WEBHOOK_SECRET: TEST_WEBHOOK_SECRET,
    OFFER_TTL_SECONDS: '0.5',
    WORKER_TICK_MS: '10',
    DISPATCH_RETRY_MS: '40',
    ...overrides,
  });
}

export async function makeTestApp(overrides: Record<string, string> = {}): Promise<{
  app: FastifyInstance;
  ctx: AppContext;
}> {
  const built = await buildApp({ config: testConfig(overrides), logger: false });
  await built.app.ready();
  return built;
}

export interface CallOptions {
  method?: InjectOptions['method'];
  url: string;
  token?: string;
  body?: unknown;
  raw?: string;
  headers?: Record<string, string>;
}

export interface CallResult {
  status: number;
  body: any;
  text: string;
  headers: LightMyRequestResponse['headers'];
}

export async function call(app: FastifyInstance, opts: CallOptions): Promise<CallResult> {
  const headers: Record<string, string> = { ...(opts.headers ?? {}) };
  if (opts.token) headers.authorization = `Bearer ${opts.token}`;
  const injectOpts: InjectOptions = { method: opts.method ?? 'GET', url: opts.url, headers };
  if (opts.raw !== undefined) {
    headers['content-type'] = headers['content-type'] ?? 'application/json';
    injectOpts.payload = opts.raw;
  } else if (opts.body !== undefined) {
    injectOpts.payload = opts.body as InjectOptions['payload'];
  }
  const res = await app.inject(injectOpts);
  let body: any = null;
  try {
    body = res.json();
  } catch {
    body = null;
  }
  return { status: res.statusCode, body, text: res.body, headers: res.headers };
}

export function signWebhook(
  raw: string,
  secret: string = TEST_WEBHOOK_SECRET,
  timestampSeconds: number = Math.floor(Date.now() / 1000),
): string {
  const signature = createHmac('sha256', secret).update(`${timestampSeconds}.${raw}`).digest('hex');
  return `t=${timestampSeconds},v1=${signature}`;
}

export async function sendWebhook(
  app: FastifyInstance,
  body: unknown,
  secret: string = TEST_WEBHOOK_SECRET,
): Promise<CallResult> {
  const raw = JSON.stringify(body);
  return call(app, {
    method: 'POST',
    url: '/api/payments/webhook',
    raw,
    headers: { 'x-signature': signWebhook(raw, secret) },
  });
}

export function newEventId(): string {
  return `evt_${randomUUID()}`;
}

export async function waitFor<T>(
  fn: () => Promise<T | undefined | null | false> | T | undefined | null | false,
  timeoutMs = 5000,
  label = 'condition',
): Promise<T> {
  const start = Date.now();
  let lastError: unknown;
  while (Date.now() - start < timeoutMs) {
    try {
      const value = await fn();
      if (value) return value;
    } catch (err) {
      lastError = err;
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  const suffix = lastError ? `: ${String(lastError)}` : '';
  throw new Error(`Timed out waiting for ${label} after ${timeoutMs}ms${suffix}`);
}

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
