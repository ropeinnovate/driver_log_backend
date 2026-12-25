import { createHash, createHmac, randomBytes, randomInt, timingSafeEqual } from 'node:crypto';
import bcrypt from 'bcryptjs';
import { env } from '../config/env.js';

export const sha256 = (value: string) => createHash('sha256').update(value).digest('hex');

export const newSessionToken = () => randomBytes(32).toString('base64url');

/**
 * One-time passwords: 8 characters from an alphabet without look-alikes
 * (no 0/O, 1/I/L), easy to read out over the phone.
 */
const OTP_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
export function newOneTimePassword(length = 8): string {
  let out = '';
  for (let i = 0; i < length; i++) out += OTP_ALPHABET[randomInt(OTP_ALPHABET.length)];
  return out;
}

export const hashPassword = (plain: string) => bcrypt.hash(plain, env.BCRYPT_ROUNDS);
/**
 * OTPs are random (8 chars from 31 symbols, ~40 bits), single-use, expire in
 * hours and sit behind the login lockout, so they are stored as an HMAC keyed
 * with OTP_SECRET (kept out of the database) rather than with bcrypt. bcryptjs
 * runs on the event loop: ~110 ms per hash would freeze the API for minutes
 * while a 1,000-driver upload sends its OTPs.
 */
export const hashOneTimePassword = (otp: string) =>
  createHmac('sha256', env.OTP_SECRET).update(otp.trim().toUpperCase()).digest('hex');

export function verifyOneTimePassword(input: string, hash: string | null | undefined): boolean {
  if (!hash) return false;
  const a = Buffer.from(hashOneTimePassword(input), 'hex');
  const b = Buffer.from(hash, 'hex');
  return a.length === b.length && timingSafeEqual(a, b);
}

export const verifyPassword = (plain: string, hash: string | null | undefined) =>
  hash ? bcrypt.compare(plain, hash) : Promise.resolve(false);

/** Compared against when the phone is unknown, so response time does not reveal which numbers exist. */
export const DUMMY_HASH = bcrypt.hashSync('not-a-real-password', 10);
