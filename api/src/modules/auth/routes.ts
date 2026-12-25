import { Router } from 'express';
import rateLimit from 'express-rate-limit';
import { ADMIN_ROLES, loginRequest, setPasswordRequest } from '@logbook/shared';
import { db } from '../../db/knex.js';
import { env, isTest } from '../../config/env.js';
import { DUMMY_HASH, hashPassword, newSessionToken, sha256, verifyOneTimePassword, verifyPassword } from '../../lib/crypto.js';
import { HttpError, badRequest, unauthorized } from '../../lib/errors.js';
import { normalisePhone } from '../../lib/phone.js';
import { clearSessionCookie, requireAuth, setSessionCookie } from '../../middleware/auth.js';
import { parseBody } from '../../middleware/validate.js';
import { audit } from '../audit/audit.js';
import { getSessionUser } from './session-user.js';

export const authRouter = Router();

const INVALID = 'Phone number or password is incorrect';

const isEmail = (v: string) => v.includes('@');
const loginKey = (v: string) => (isEmail(v) ? v.trim().toLowerCase() : v.replace(/\D/g, '').slice(-10));

/** Phone for everyone; email only for admin accounts, and only when exactly one admin has it. */
async function findLoginUser(identifier: string) {
  if (isEmail(identifier)) {
    const rows = await db('users').whereRaw('LOWER(email) = ?', [identifier.trim().toLowerCase()]).whereIn('role', ADMIN_ROLES).limit(2);
    return rows.length === 1 ? rows[0] : undefined;
  }
  const phone = normalisePhone(identifier);
  return phone ? db('users').where({ phone }).first() : undefined;
}

// Many drivers can share one mobile-network IP, so the tight limit is per
// IP + phone, with a loose per-IP ceiling on top.
const perPhoneLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 10,
  standardHeaders: 'draft-7',
  legacyHeaders: false,
  skip: () => isTest,
  keyGenerator: (req) => `${req.ip}|${loginKey(String(req.body?.phone ?? ''))}`,
  message: { error: { code: 'rate_limited', message: 'Too many attempts. Please wait a few minutes.' } },
});
const perIpLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 500,
  standardHeaders: 'draft-7',
  legacyHeaders: false,
  skip: () => isTest,
  message: { error: { code: 'rate_limited', message: 'Too many attempts. Please wait a few minutes.' } },
});

authRouter.post('/login', perIpLimiter, perPhoneLimiter, async (req, res) => {
  const body = parseBody(loginRequest, req);
  const user = await findLoginUser(body.phone);

  if (!user || !user.active) {
    await verifyPassword(body.password, DUMMY_HASH); // keep timing similar
    throw unauthorized(INVALID);
  }
  if (user.locked_until && new Date(user.locked_until) > new Date()) {
    const minutes = Math.ceil((new Date(user.locked_until).getTime() - Date.now()) / 60_000);
    throw new HttpError(423, 'locked', `Too many failed attempts. Try again in ${minutes} minute${minutes === 1 ? '' : 's'}, or ask an admin to reset your password.`);
  }

  let scope: 'full' | 'password_change' | null = null;
  let usedOtp = false;
  // Always run one bcrypt compare, so a user with only an OTP answers as slowly as everyone else.
  const passwordOk = await verifyPassword(body.password, user.password_hash ?? DUMMY_HASH);
  if (passwordOk && user.password_hash) {
    scope = user.must_change_password ? 'password_change' : 'full';
  } else if (user.otp_hash && user.otp_expires_at && new Date(user.otp_expires_at) > new Date()) {
    if (verifyOneTimePassword(body.password, user.otp_hash)) {
      scope = 'password_change';
      usedOtp = true;
    }
  }

  if (!scope) {
    const failures = user.failed_login_count + 1;
    const lock = failures >= env.LOGIN_MAX_FAILURES;
    await db('users')
      .where({ id: user.id })
      .update({
        failed_login_count: lock ? 0 : failures,
        locked_until: lock ? new Date(Date.now() + env.LOGIN_LOCK_MINUTES * 60_000) : user.locked_until,
      });
    if (lock) await audit(db, req, { action: 'auth.locked', entityType: 'user', entityId: user.id, actorUserId: user.id });
    throw unauthorized(INVALID);
  }

  const token = newSessionToken();
  await db.transaction(async (trx) => {
    await trx('users').where({ id: user.id }).update({ failed_login_count: 0, locked_until: null, last_login_at: new Date() });
    await trx('sessions').insert({
      user_id: user.id,
      token_hash: sha256(token),
      scope,
      expires_at: new Date(Date.now() + env.SESSION_TTL_DAYS * 24 * 3600 * 1000),
      last_seen_at: new Date(),
      ip: req.ip ?? null,
      user_agent: (req.get('user-agent') ?? '').slice(0, 255),
    });
    await audit(trx, req, { action: usedOtp ? 'auth.login_otp' : 'auth.login', entityType: 'user', entityId: user.id, actorUserId: user.id });
  });
  setSessionCookie(res, token);
  res.json({ user: await getSessionUser(user.id) });
});

authRouter.get('/me', requireAuth({ allowPasswordChangeScope: true }), async (req, res) => {
  const user = await getSessionUser(req.auth!.userId);
  if (!user) throw unauthorized();
  res.json({ user });
});

authRouter.post('/password', requireAuth({ allowPasswordChangeScope: true }), async (req, res) => {
  const body = parseBody(setPasswordRequest, req);
  const auth = req.auth!;
  const user = await db('users').where({ id: auth.userId }).first();
  if (!user) throw unauthorized();

  // A normal session must prove the current password. An OTP session already did.
  if (auth.scope === 'full') {
    if (!body.currentPassword || !(await verifyPassword(body.currentPassword, user.password_hash))) {
      throw badRequest('Current password is incorrect', { currentPassword: 'Current password is incorrect' });
    }
  }
  if (await verifyPassword(body.newPassword, user.password_hash)) {
    throw badRequest('Choose a password you have not used before', { newPassword: 'Choose a different password' });
  }

  const hash = await hashPassword(body.newPassword);
  await db.transaction(async (trx) => {
    await trx('users').where({ id: user.id }).update({
      password_hash: hash,
      otp_hash: null, // the one-time password stops working now
      otp_expires_at: null,
      must_change_password: false,
      password_changed_at: new Date(),
    });
    // End every other session; upgrade this one to full access.
    await trx('sessions').where({ user_id: user.id }).whereNot({ id: auth.sessionId }).delete();
    await trx('sessions').where({ id: auth.sessionId }).update({ scope: 'full' });
    await audit(trx, req, { action: auth.scope === 'full' ? 'auth.password_changed' : 'auth.password_set', entityType: 'user', entityId: user.id });
  });
  res.json({ user: await getSessionUser(user.id) });
});

authRouter.post('/logout', async (req, res) => {
  if (req.auth) await db('sessions').where({ id: req.auth.sessionId }).delete();
  clearSessionCookie(res);
  res.status(204).end();
});
