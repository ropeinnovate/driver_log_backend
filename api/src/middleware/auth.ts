import type { NextFunction, Request, RequestHandler, Response } from 'express';
import type { Role } from '@logbook/shared';
import { db } from '../db/knex.js';
import { env } from '../config/env.js';
import { sha256 } from '../lib/crypto.js';
import { forbidden, unauthorized, HttpError } from '../lib/errors.js';

export const SESSION_COOKIE = 'dl_session';

export interface AuthContext {
  sessionId: number;
  userId: number;
  role: Role;
  scope: 'full' | 'password_change';
  name: string;
}

declare global {
  // eslint-disable-next-line @typescript-eslint/no-namespace
  namespace Express {
    interface Request {
      auth?: AuthContext;
    }
  }
}

const SLIDE_AFTER_MS = 60 * 60 * 1000; // extend expiry at most once an hour

export function setSessionCookie(res: Response, token: string) {
  res.cookie(SESSION_COOKIE, token, {
    httpOnly: true,
    secure: env.COOKIE_SECURE,
    sameSite: 'lax',
    path: '/api',
    maxAge: env.SESSION_TTL_DAYS * 24 * 3600 * 1000,
  });
}

export function clearSessionCookie(res: Response) {
  res.clearCookie(SESSION_COOKIE, { path: '/api', httpOnly: true, secure: env.COOKIE_SECURE, sameSite: 'lax' });
}

/** Loads the session from the cookie if there is one. Never rejects; use requireAuth for that. */
export const loadSession: RequestHandler = async (req, res, next) => {
  const token = req.cookies?.[SESSION_COOKIE];
  if (!token || typeof token !== 'string') return next();
  const row = await db('sessions as s')
    .join('users as u', 'u.id', 's.user_id')
    .where('s.token_hash', sha256(token))
    .where('s.expires_at', '>', new Date())
    .where('u.active', true)
    .first('s.id', 's.user_id', 's.scope', 's.last_seen_at', 'u.role', 'u.name');
  if (!row) {
    clearSessionCookie(res);
    return next();
  }
  req.auth = { sessionId: row.id, userId: row.user_id, role: row.role, scope: row.scope, name: row.name };
  if (Date.now() - new Date(row.last_seen_at).getTime() > SLIDE_AFTER_MS) {
    const expires = new Date(Date.now() + env.SESSION_TTL_DAYS * 24 * 3600 * 1000);
    await db('sessions').where({ id: row.id }).update({ last_seen_at: new Date(), expires_at: expires });
    setSessionCookie(res, token);
  }
  next();
};

/** Requires a full session. A one-time-password session can only reach routes that opt in with allowPasswordChangeScope. */
export function requireAuth(opts: { allowPasswordChangeScope?: boolean } = {}): RequestHandler {
  return (req, _res, next) => {
    if (!req.auth) return next(unauthorized());
    if (req.auth.scope === 'password_change' && !opts.allowPasswordChangeScope) {
      return next(new HttpError(403, 'password_change_required', 'Please set a new password first'));
    }
    next();
  };
}

export function requireRole(...roles: Role[]): RequestHandler {
  return (req, _res, next) => {
    if (!req.auth) return next(unauthorized());
    if (!roles.includes(req.auth.role)) return next(forbidden());
    next();
  };
}

/**
 * CSRF defence on top of SameSite=Lax: browsers will not add a custom
 * header to a cross-site form post, and the API has no CORS, so a page on
 * another origin cannot send it with fetch either.
 */
export function requireCsrfHeader(req: Request, _res: Response, next: NextFunction) {
  if (['GET', 'HEAD', 'OPTIONS'].includes(req.method)) return next();
  if (req.get('x-requested-with') !== 'logbook') return next(forbidden('Missing request header'));
  next();
}
