import type { FastifyInstance } from 'fastify';
import type { Static } from '@sinclair/typebox';
import type { AppContext } from '../orders.js';
import { hashPassword, newId, verifyPassword } from '../crypto.js';
import { AppError } from '../errors.js';
import { getUserRow, iso } from '../serializers.js';
import { AuthResponse, LoginBody, RegisterBody } from '../schemas.js';
import type { Role } from '../types.js';

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export function seedAdmin(ctx: AppContext): void {
  const email = ctx.config.adminEmail.trim().toLowerCase();
  const existing = ctx.db.prepare("SELECT id FROM users WHERE role = 'admin' AND email = ?").get(email);
  if (existing) return;
  const now = Date.now();
  const passwordHash = hashPassword(ctx.config.adminPassword);
  ctx.db
    .prepare(
      `INSERT OR IGNORE INTO users
         (id, role, name, email, password_hash, capacity, lat, lng, is_online, last_seen_at,
          heading, speed_kmh, active_orders, created_at)
       VALUES (?, 'admin', 'Tomato Admin', ?, ?, NULL, NULL, NULL, 0, NULL, NULL, NULL, 0, ?)`,
    )
    .run(newId('adm'), email, passwordHash, now);
}

function validateEmail(raw: string): string {
  const email = raw.trim().toLowerCase();
  if (email.length > 254 || !EMAIL_RE.test(email)) {
    throw new AppError(400, 'VALIDATION_ERROR', 'email must be a valid email address.');
  }
  return email;
}

export async function registerAuthRoutes(app: FastifyInstance, ctx: AppContext): Promise<void> {
  app.post<{ Body: Static<typeof RegisterBody> }>(
    '/api/auth/register',
    {
      schema: {
        tags: ['Auth'],
        summary: 'Register a customer, restaurant or rider',
        body: RegisterBody,
        response: { 201: AuthResponse },
      },
    },
    async (req, reply) => {
      const body = req.body;
      if (!body || typeof body !== 'object') {
        throw new AppError(400, 'VALIDATION_ERROR', 'Request body must be a JSON object.');
      }
      const role = body.role as Role;
      if (role !== 'customer' && role !== 'restaurant' && role !== 'rider') {
        throw new AppError(400, 'VALIDATION_ERROR', 'role must be customer, restaurant or rider.');
      }
      const name = String(body.name ?? '').trim();
      if (name.length < 1 || name.length > 100) {
        throw new AppError(400, 'VALIDATION_ERROR', 'name must be 1 to 100 characters.');
      }
      const email = validateEmail(String(body.email ?? ''));
      const password = String(body.password ?? '');
      if (password.length < 8 || password.length > 200) {
        throw new AppError(400, 'VALIDATION_ERROR', 'password must be 8 to 200 characters.');
      }

      let capacity: number | null = null;
      let lat: number | null = null;
      let lng: number | null = null;

      if (role === 'rider') {
        capacity = body.capacity === undefined ? 2 : Number(body.capacity);
        if (!Number.isInteger(capacity) || capacity < 1 || capacity > 20) {
          throw new AppError(400, 'VALIDATION_ERROR', 'capacity must be an integer from 1 to 20.');
        }
      }

      const hasLat = body.lat !== undefined && body.lat !== null;
      const hasLng = body.lng !== undefined && body.lng !== null;
      if (hasLat !== hasLng) {
        throw new AppError(400, 'VALIDATION_ERROR', 'lat and lng must be sent together.');
      }
      if (hasLat && hasLng) {
        lat = Number(body.lat);
        lng = Number(body.lng);
        if (!Number.isFinite(lat) || !Number.isFinite(lng) || lat < -90 || lat > 90 || lng < -180 || lng > 180) {
          throw new AppError(400, 'VALIDATION_ERROR', 'lat or lng is outside the valid range.');
        }
      }
      if (role === 'restaurant' && (lat === null || lng === null)) {
        throw new AppError(400, 'VALIDATION_ERROR', 'Restaurants must provide lat and lng.');
      }

      const existing = ctx.db.prepare('SELECT id FROM users WHERE email = ?').get(email);
      if (existing) throw new AppError(409, 'EMAIL_IN_USE', 'An account with this email already exists.');

      const id = newId(role === 'customer' ? 'cus' : role === 'restaurant' ? 'rst' : 'rid');
      const now = Date.now();
      const passwordHash = hashPassword(password);
      const online = role === 'rider' && lat !== null && lng !== null ? 1 : 0;
      const lastSeen = online ? now : null;

      const tx = ctx.db.transaction(() => {
        const info = ctx.db
          .prepare(
            `INSERT INTO users
               (id, role, name, email, password_hash, capacity, lat, lng, is_online, last_seen_at,
                heading, speed_kmh, active_orders, created_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, 0, ?)`,
          )
          .run(id, role, name, email, passwordHash, capacity, lat, lng, online, lastSeen, now);
        if (role === 'rider' && lat !== null && lng !== null) {
          ctx.db
            .prepare(
              `INSERT OR REPLACE INTO rider_geo (rid, min_lat, max_lat, min_lng, max_lng)
               VALUES (?, ?, ?, ?, ?)`,
            )
            .run(Number(info.lastInsertRowid), lat, lat, lng, lng);
        }
      });
      try {
        tx.immediate();
      } catch (err) {
        if (String(err).includes('UNIQUE')) {
          throw new AppError(409, 'EMAIL_IN_USE', 'An account with this email already exists.');
        }
        throw err;
      }

      const token = await ctx.auth.sign({ id, role, name, capacity });
      return reply.code(201).send({ token, actor: { id, role, name, capacity } });
    },
  );

  app.post<{ Body: Static<typeof LoginBody> }>(
    '/api/auth/login',
    {
      schema: {
        tags: ['Auth'],
        summary: 'Log in and receive a JWT',
        body: LoginBody,
        response: { 200: AuthResponse },
      },
    },
    async (req, reply) => {
      const email = String(req.body?.email ?? '').trim().toLowerCase();
      const password = String(req.body?.password ?? '');
      if (!email || !password) {
        throw new AppError(400, 'VALIDATION_ERROR', 'email and password are required.');
      }
      const user = ctx.db.prepare('SELECT * FROM users WHERE email = ?').get(email) as
        | {
            id: string;
            role: Role;
            name: string;
            password_hash: string | null;
            capacity: number | null;
          }
        | undefined;
      if (!user || !verifyPassword(password, user.password_hash)) {
        throw new AppError(401, 'INVALID_CREDENTIALS', 'The email or password is incorrect.');
      }
      const token = await ctx.auth.sign({
        id: user.id,
        role: user.role,
        name: user.name,
        capacity: user.capacity,
      });
      return reply.code(200).send({
        token,
        actor: { id: user.id, role: user.role, name: user.name, capacity: user.capacity },
      });
    },
  );

  app.get(
    '/api/auth/me',
    { schema: { tags: ['Auth'], summary: 'Current authenticated actor', security: [{ bearerAuth: [] }] } },
    async (req, reply) => {
      const user = await ctx.auth.authenticate(req);
      const row = getUserRow(ctx.db, user.id);
      if (!row) throw new AppError(404, 'ACTOR_NOT_FOUND', 'The actor no longer exists.');
      return reply.send({
        id: row.id,
        role: row.role,
        name: row.name,
        email: row.email,
        capacity: row.capacity,
        online: row.role === 'rider' ? row.is_online === 1 : undefined,
        last_seen_at: iso(row.last_seen_at),
        active_orders: row.role === 'rider' ? row.active_orders : undefined,
      });
    },
  );
}
