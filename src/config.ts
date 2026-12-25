export interface AppConfig {
  port: number;
  host: string;
  logLevel: string;
  dbPath: string;
  jwtSecret: string;
  jwtTtl: string;
  adminEmail: string;
  adminPassword: string;
  evalMode: boolean;
  webhookSecret: string;
  webhookToleranceSeconds: number;
  offerTtlMs: number;
  riderOfflineMs: number;
  dispatchRadiusKm: number;
  riderSpeedKmh: number;
  workerTickMs: number;
  dispatchRetryMs: number;
}

function numberFromEnv(
  env: NodeJS.ProcessEnv,
  name: string,
  fallback: number,
  opts: { min?: number; max?: number; integer?: boolean } = {},
): number {
  const raw = env[name];
  if (raw === undefined || raw === '') return fallback;
  const value = Number(raw);
  if (!Number.isFinite(value)) return fallback;
  if (opts.integer && !Number.isInteger(value)) return fallback;
  if (opts.min !== undefined && value < opts.min) return fallback;
  if (opts.max !== undefined && value > opts.max) return fallback;
  return value;
}

function boolFromEnv(env: NodeJS.ProcessEnv, name: string, fallback: boolean): boolean {
  const raw = env[name];
  if (raw === undefined || raw === '') return fallback;
  return !['0', 'false', 'no', 'off'].includes(raw.trim().toLowerCase());
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  const offerTtlSeconds = numberFromEnv(env, 'OFFER_TTL_SECONDS', 30, { min: 0.05, max: 3600 });
  const riderOfflineSeconds = numberFromEnv(env, 'RIDER_OFFLINE_SECONDS', 60, { min: 1, max: 86400 });

  return {
    port: numberFromEnv(env, 'PORT', 3000, { min: 1, max: 65535, integer: true }),
    host: env.HOST || '0.0.0.0',
    logLevel: env.LOG_LEVEL || 'info',
    dbPath: env.DATABASE_PATH || './data/tomato.db',
    jwtSecret: env.JWT_SECRET || 'tomato-local-dev-jwt-secret-change-me',
    jwtTtl: env.JWT_TTL || '7d',
    adminEmail: env.ADMIN_EMAIL || 'admin@tomato.local',
    adminPassword: env.ADMIN_PASSWORD || 'tomato-admin',
    // Enabled by default so local runs and the provided test suite work out of
    // the box. Set EVAL_MODE=false (or 0/no/off) to remove the test hooks.
    evalMode: boolFromEnv(env, 'EVAL_MODE', true),
    webhookSecret: env.WEBHOOK_SECRET || 'whsec_aiopen_r2_test',
    webhookToleranceSeconds: numberFromEnv(env, 'WEBHOOK_TOLERANCE_SECONDS', 0, { min: 0, max: 86400 }),
    offerTtlMs: Math.round(offerTtlSeconds * 1000),
    riderOfflineMs: Math.round(riderOfflineSeconds * 1000),
    dispatchRadiusKm: numberFromEnv(env, 'DISPATCH_RADIUS_KM', 10, { min: 0.01, max: 500 }),
    riderSpeedKmh: numberFromEnv(env, 'RIDER_SPEED_KMH', 25, { min: 1, max: 120 }),
    workerTickMs: numberFromEnv(env, 'WORKER_TICK_MS', 25, { min: 5, max: 5000, integer: true }),
    dispatchRetryMs: numberFromEnv(env, 'DISPATCH_RETRY_MS', 1000, { min: 20, max: 60000, integer: true }),
  };
}
