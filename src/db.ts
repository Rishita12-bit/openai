import Database from 'better-sqlite3';
import fs from 'node:fs';
import path from 'node:path';
import type { AppConfig } from './config.js';
import { createTursoDatabase } from './turso-db.js';

export type Db = Database.Database;

const SCHEMA = `
CREATE TABLE IF NOT EXISTS users (
  id TEXT PRIMARY KEY,
  role TEXT NOT NULL CHECK (role IN ('customer', 'restaurant', 'rider', 'admin')),
  name TEXT NOT NULL,
  email TEXT NOT NULL UNIQUE,
  password_hash TEXT,
  capacity INTEGER,
  lat REAL,
  lng REAL,
  is_online INTEGER NOT NULL DEFAULT 0,
  last_seen_at INTEGER,
  heading REAL,
  speed_kmh REAL,
  active_orders INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_users_role ON users(role);
CREATE INDEX IF NOT EXISTS idx_users_rider_online ON users(role, is_online, last_seen_at);

-- Bounding box for each rider's latest position. The Turso build does not
-- support R*Tree virtual tables, so this is a regular table. The id is the
-- users table rowid of the rider.
CREATE TABLE IF NOT EXISTS rider_geo (
  rid INTEGER PRIMARY KEY,
  min_lat REAL NOT NULL,
  max_lat REAL NOT NULL,
  min_lng REAL NOT NULL,
  max_lng REAL NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_rider_geo_lat ON rider_geo(min_lat, max_lat);
CREATE INDEX IF NOT EXISTS idx_rider_geo_lng ON rider_geo(min_lng, max_lng);

CREATE TABLE IF NOT EXISTS orders (
  id TEXT PRIMARY KEY,
  customer_id TEXT NOT NULL REFERENCES users(id),
  restaurant_id TEXT NOT NULL REFERENCES users(id),
  status TEXT NOT NULL CHECK (status IN ('PLACED', 'ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED', 'CANCELLED')),
  payment_status TEXT NOT NULL DEFAULT 'PENDING' CHECK (payment_status IN ('PENDING', 'PAID')),
  payment_amount REAL,
  paid_at INTEGER,
  total REAL NOT NULL,
  currency TEXT NOT NULL DEFAULT 'USD',
  items_json TEXT NOT NULL,
  pickup_lat REAL NOT NULL,
  pickup_lng REAL NOT NULL,
  delivery_lat REAL NOT NULL,
  delivery_lng REAL NOT NULL,
  delivery_address TEXT,
  notes TEXT,
  rider_id TEXT REFERENCES users(id),
  dispatch_status TEXT NOT NULL DEFAULT 'NOT_READY',
  accepted_at INTEGER,
  ready_at INTEGER,
  picked_up_at INTEGER,
  delivered_at INTEGER,
  cancelled_at INTEGER,
  cancel_reason TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_orders_customer ON orders(customer_id, created_at);
CREATE INDEX IF NOT EXISTS idx_orders_restaurant ON orders(restaurant_id, created_at);
CREATE INDEX IF NOT EXISTS idx_orders_rider_status ON orders(rider_id, status);
CREATE INDEX IF NOT EXISTS idx_orders_ready ON orders(status, rider_id, dispatch_status);

CREATE TABLE IF NOT EXISTS offers (
  id TEXT PRIMARY KEY,
  order_id TEXT NOT NULL REFERENCES orders(id),
  rider_id TEXT NOT NULL REFERENCES users(id),
  status TEXT NOT NULL CHECK (status IN ('pending', 'accepted', 'expired', 'superseded')),
  expires_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  responded_at INTEGER
);

-- Guarantees at most one live offer per order even if dispatch code runs twice.
CREATE UNIQUE INDEX IF NOT EXISTS idx_offers_one_pending_per_order
  ON offers(order_id) WHERE status = 'pending';
CREATE INDEX IF NOT EXISTS idx_offers_rider_status ON offers(rider_id, status, expires_at);
CREATE INDEX IF NOT EXISTS idx_offers_order ON offers(order_id, created_at);

-- Durable queue consumed by the background dispatch worker.
CREATE TABLE IF NOT EXISTS dispatch_jobs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  type TEXT NOT NULL,
  order_id TEXT,
  run_at INTEGER NOT NULL,
  status TEXT NOT NULL DEFAULT 'queued' CHECK (status IN ('queued', 'processing')),
  attempts INTEGER NOT NULL DEFAULT 0,
  locked_at INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_jobs_due ON dispatch_jobs(status, run_at);
CREATE UNIQUE INDEX IF NOT EXISTS idx_jobs_one_queued_per_order
  ON dispatch_jobs(type, order_id) WHERE status = 'queued';

CREATE TABLE IF NOT EXISTS idempotency_keys (
  customer_id TEXT NOT NULL,
  key TEXT NOT NULL,
  request_hash TEXT NOT NULL,
  order_id TEXT NOT NULL REFERENCES orders(id),
  created_at INTEGER NOT NULL,
  PRIMARY KEY (customer_id, key)
);

CREATE TABLE IF NOT EXISTS webhook_events (
  id TEXT PRIMARY KEY,
  type TEXT NOT NULL,
  order_id TEXT,
  received_at INTEGER NOT NULL
);
`;

export function openDatabase(dbPath: string): Db {
  if (dbPath !== ':memory:') {
    fs.mkdirSync(path.dirname(path.resolve(dbPath)), { recursive: true });
  }
  const db = new Database(dbPath);
  db.pragma('foreign_keys = ON');
  db.pragma('busy_timeout = 5000');
  if (dbPath !== ':memory:') {
    db.pragma('journal_mode = WAL');
    db.pragma('synchronous = NORMAL');
  }
  dropLegacyRiderGeo(db);
  db.exec(SCHEMA);
  return db;
}

function dropLegacyRiderGeo(db: Db): void {
  try {
    const geo = db
      .prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'rider_geo'")
      .get() as { sql?: string } | undefined;
    if (geo?.sql && /using\s+rtree/i.test(geo.sql)) {
      db.exec('DROP TABLE rider_geo;');
    }
  } catch {
    // A new database has no rider_geo table yet.
  }
}

export function openAppDatabase(config: AppConfig): Db {
  const tursoUrl = process.env.TURSO_DATABASE_URL;
  const tursoToken = process.env.TURSO_AUTH_TOKEN;
  if (tursoUrl && tursoToken) {
    const db = createTursoDatabase(tursoUrl, tursoToken);
    dropLegacyRiderGeo(db);
    db.exec(SCHEMA);
    return db;
  }
  return openDatabase(config.dbPath);
}
