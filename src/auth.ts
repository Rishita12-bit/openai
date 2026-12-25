import { jwtVerify, SignJWT } from 'jose';
import type { FastifyRequest } from 'fastify';
import type { AppConfig } from './config.js';
import { AppError } from './errors.js';
import { ROLES, type Role } from './types.js';

export interface AuthUser {
  id: string;
  role: Role;
  name: string;
  capacity?: number | null;
}

export interface JwtClaims {
  sub: string;
  role: Role;
  name: string;
  capacity?: number | null;
}

export class AuthService {
  private readonly key: Uint8Array;
  private readonly issuer = 'tomato';

  constructor(private readonly config: AppConfig) {
    this.key = new TextEncoder().encode(config.jwtSecret);
  }

  async sign(user: AuthUser): Promise<string> {
    const claims: Record<string, unknown> = { role: user.role, name: user.name };
    if (user.capacity !== undefined) claims.capacity = user.capacity;
    return new SignJWT(claims)
      .setProtectedHeader({ alg: 'HS256', typ: 'JWT' })
      .setSubject(user.id)
      .setIssuer(this.issuer)
      .setIssuedAt()
      .setExpirationTime(this.config.jwtTtl)
      .sign(this.key);
  }

  async verifyToken(token: string): Promise<AuthUser> {
    try {
      const { payload } = await jwtVerify(token, this.key, { issuer: this.issuer });
      if (!payload.sub || typeof payload.role !== 'string' || !ROLES.includes(payload.role as Role)) {
        throw new Error('Missing claims');
      }
      return {
        id: payload.sub,
        role: payload.role as Role,
        name: typeof payload.name === 'string' ? payload.name : '',
        capacity: typeof payload.capacity === 'number' ? payload.capacity : null,
      };
    } catch {
      throw new AppError(401, 'INVALID_TOKEN', 'The access token is invalid or expired.');
    }
  }

  private extractToken(req: FastifyRequest, allowQueryToken: boolean): string | undefined {
    const header = req.headers.authorization;
    if (typeof header === 'string' && header.toLowerCase().startsWith('bearer ')) {
      const token = header.slice(7).trim();
      if (token) return token;
    }
    if (allowQueryToken) {
      const query = req.query as Record<string, unknown> | undefined;
      if (query && typeof query.token === 'string' && query.token) return query.token;
    }
    return undefined;
  }

  async authenticate(
    req: FastifyRequest,
    opts: { allowQueryToken?: boolean; roles?: readonly Role[] } = {},
  ): Promise<AuthUser> {
    const token = this.extractToken(req, opts.allowQueryToken === true);
    if (!token) {
      throw new AppError(401, 'UNAUTHORIZED', 'Missing bearer token.');
    }
    const user = await this.verifyToken(token);
    if (opts.roles && !opts.roles.includes(user.role)) {
      throw new AppError(403, 'FORBIDDEN', 'Your role is not allowed to do this.');
    }
    return user;
  }
}
