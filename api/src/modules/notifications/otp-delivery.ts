import type { ResetPasswordResponse } from '@logbook/shared';
import { db } from '../../db/knex.js';
import { env } from '../../config/env.js';
import { emailChannel, smsChannel, DeliveryError } from './channels.js';

export interface OtpRecipient {
  id: number;
  name: string;
  phone: string;
  email: string | null;
}

function messageText(name: string, otp: string, expiresAt: Date) {
  const first = name.split(' ')[0];
  const hours = Math.round((expiresAt.getTime() - Date.now()) / 3_600_000);
  return `Hello ${first}, your Driver Logbook one-time password is ${otp}. Log in at ${env.APP_URL} with your phone number. It expires in ${hours} hours.`;
}

const escapeHtml = (s: string) => s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);

/**
 * Sends the OTP by SMS, and by email when the user has one. Each attempt is
 * recorded in message_deliveries with its status; the OTP itself is never stored.
 */
export async function deliverOtp(
  user: OtpRecipient,
  otp: string,
  expiresAt: Date,
  uploadBatchId: number | null = null,
): Promise<ResetPasswordResponse['delivered']> {
  const text = messageText(user.name, otp, expiresAt);
  const results: ResetPasswordResponse['delivered'] = [];

  const attempt = async (channel: 'sms' | 'email', provider: string, send: () => Promise<{ providerRef: string | null }>) => {
    const [id] = await db('message_deliveries').insert({ user_id: user.id, upload_batch_id: uploadBatchId, channel, purpose: 'otp', status: 'pending', provider });
    try {
      const { providerRef } = await send();
      await db('message_deliveries').where({ id }).update({ status: 'sent', provider_ref: providerRef });
      results.push({ channel, status: 'sent' });
    } catch (err) {
      const error = err instanceof DeliveryError ? err.message : 'Unexpected error while sending';
      await db('message_deliveries').where({ id }).update({ status: 'failed', error });
      results.push({ channel, status: 'failed', error });
    }
  };

  if (smsChannel) await attempt('sms', smsChannel.name, () => smsChannel!.send(user.phone, text));
  if (emailChannel && user.email) {
    const html = `<p>${escapeHtml(text).replace(otp, `<strong style="font-size:18px;letter-spacing:2px">${otp}</strong>`)}</p>`;
    await attempt('email', emailChannel.name, () => emailChannel!.send(user.email!, 'Your Driver Logbook one-time password', text, html));
  }
  return results;
}

/** Runs tasks with a fixed concurrency. */
export async function runPool<T>(items: T[], concurrency: number, worker: (item: T) => Promise<void>) {
  let index = 0;
  const runners = Array.from({ length: Math.min(concurrency, items.length) }, async () => {
    while (index < items.length) {
      const item = items[index++];
      await worker(item);
    }
  });
  await Promise.all(runners);
}
