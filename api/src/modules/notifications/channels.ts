import { env } from '../../config/env.js';
import { logger } from '../../lib/logger.js';

const TIMEOUT_MS = 10_000;

export interface SendResult {
  provider: string;
  providerRef: string | null;
}

export class DeliveryError extends Error {}

export interface SmsChannel {
  name: string;
  send(toE164: string, text: string): Promise<SendResult>;
}
export interface EmailChannel {
  name: string;
  send(to: string, subject: string, text: string, html: string): Promise<SendResult>;
}

/** Messages captured by the console channels. Tests read OTPs from here. */
export const consoleOutbox: { channel: 'sms' | 'email'; to: string; text: string }[] = [];

const consoleSms: SmsChannel = {
  name: 'console',
  async send(to, text) {
    consoleOutbox.push({ channel: 'sms', to, text });
    logger.info({ to }, `[console sms] ${text}`);
    return { provider: 'console', providerRef: null };
  },
};

const consoleEmail: EmailChannel = {
  name: 'console',
  async send(to, subject, text) {
    consoleOutbox.push({ channel: 'email', to, text });
    logger.info({ to, subject }, `[console email] ${text}`);
    return { provider: 'console', providerRef: null };
  },
};

async function request(url: string, init: RequestInit): Promise<Response> {
  try {
    return await fetch(url, { ...init, signal: AbortSignal.timeout(TIMEOUT_MS) });
  } catch {
    throw new DeliveryError('The provider could not be reached');
  }
}

const NBS_ERRORS: Record<string, string> = {
  '103': 'SMS provider refused the username or password',
  '110': 'SMS provider refused the username or password',
  '111': 'SMS provider refused the username or password',
  '130': 'SMS sender name is not registered with the provider',
  '131': 'SMS provider does not allow this message',
  '150': 'SMS balance has run out',
  '190': 'SMS provider is under maintenance',
};

/** Nigeria Bulk SMS, same request shape as Flexr's campaigner (password in the body, never the URL). */
const nigeriaBulkSms: SmsChannel = {
  name: 'nigeriabulksms',
  async send(to, text) {
    const response = await request(`${env.NIGERIA_BULK_SMS_BASE_URL}/api/?version=1.21`, {
      method: 'POST',
      body: new URLSearchParams({
        username: env.NIGERIA_BULK_SMS_USERNAME!,
        password: env.NIGERIA_BULK_SMS_PASSWORD!,
        sender: env.NIGERIA_BULK_SMS_SENDER_ID!,
        message: text,
        mobiles: to.replace(/^\+/, ''),
      }),
    });
    const body = ((await response.json().catch(() => null)) ?? {}) as Record<string, unknown>;
    // A refusal is also HTTP 200; only the body says whether it was accepted.
    if (!['ok', 'success'].includes(String(body.status).toLowerCase())) {
      const code = body.errno == null ? '' : String(body.errno);
      throw new DeliveryError(NBS_ERRORS[code] ?? `SMS provider error ${code || response.status}`);
    }
    const ref = body.data && typeof body.data === 'object' ? Object.keys(body.data)[0] ?? null : null;
    return { provider: 'nigeriabulksms', providerRef: ref };
  },
};

/** ZeptoMail, same request shape as Flexr's adapter. */
const zeptoMail: EmailChannel = {
  name: 'zeptomail',
  async send(to, subject, text, html) {
    const token = env.ZEPTOMAIL_TOKEN!;
    const response = await request(env.ZEPTOMAIL_API_URL, {
      method: 'POST',
      headers: {
        Authorization: token.startsWith('Zoho-enczapikey ') ? token : `Zoho-enczapikey ${token}`,
        'Content-Type': 'application/json',
        Accept: 'application/json',
      },
      body: JSON.stringify({
        from: { address: env.ZEPTOMAIL_FROM_ADDRESS, name: env.ZEPTOMAIL_FROM_NAME },
        to: [{ email_address: { address: to } }],
        subject,
        htmlbody: html,
        textbody: text,
      }),
    });
    if (!response.ok) {
      const detail = await response.text().catch(() => '');
      throw new DeliveryError(`Email provider rejected the message (HTTP ${response.status}) ${detail.slice(0, 200)}`);
    }
    const body = (await response.json().catch(() => ({}))) as { request_id?: string };
    return { provider: 'zeptomail', providerRef: body.request_id ?? null };
  },
};

export const smsChannel: SmsChannel | null =
  env.SMS_PROVIDER === 'nigeriabulksms' ? nigeriaBulkSms : env.SMS_PROVIDER === 'console' ? consoleSms : null;
export const emailChannel: EmailChannel | null =
  env.EMAIL_PROVIDER === 'zeptomail' ? zeptoMail : env.EMAIL_PROVIDER === 'console' ? consoleEmail : null;
