import type { Db } from '../../db/knex.js';
import { env } from '../../config/env.js';
import { hashOneTimePassword, newOneTimePassword } from '../../lib/crypto.js';

/**
 * Issues a new one-time password for a user: stores only its hash, forces a
 * password change, clears any lockout and ends every active session.
 * Returns the plain OTP so the caller can deliver it (or reveal it once).
 */
export async function issueOneTimePassword(dbOrTrx: Db, userId: number) {
  const otp = newOneTimePassword();
  const expiresAt = new Date(Date.now() + env.OTP_TTL_HOURS * 3_600_000);
  await dbOrTrx('users')
    .where({ id: userId })
    .update({
      otp_hash: hashOneTimePassword(otp),
      // A reset means the old password must stop working too.
      password_hash: null,
      otp_expires_at: expiresAt,
      must_change_password: true,
      failed_login_count: 0,
      locked_until: null,
    });
  await dbOrTrx('sessions').where({ user_id: userId }).delete();
  return { otp, expiresAt };
}
