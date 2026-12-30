import { z } from 'zod';

const bool = z
  .enum(['true', 'false', '1', '0'])
  .default('false')
  .transform((v) => v === 'true' || v === '1');

const schema = z
  .object({
    NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
    PORT: z.coerce.number().int().default(4000),
    APP_URL: z.string().url().default('http://localhost:5173'),

    DB_HOST: z.string().default('127.0.0.1'),
    DB_PORT: z.coerce.number().int().default(3306),
    DB_USER: z.string().default('logbook'),
    DB_PASSWORD: z.string().default(''),
    DB_NAME: z.string().default('driver_logbook'),
    DB_NAME_TEST: z.string().default('driver_logbook_test'),
    DB_SSL: bool,
    /**
     * Check the database server's certificate (keep true for RDS). Set false only for a
     * database on a private network with a self-signed certificate, such as Railway's MySQL:
     * the connection is still encrypted, which MySQL 8 needs to accept the password.
     */
    DB_SSL_VERIFY: z.enum(['true', 'false', '1', '0']).default('true').transform((v) => v === 'true' || v === '1'),

    COOKIE_SECURE: bool,
    SESSION_TTL_DAYS: z.coerce.number().int().min(1).max(90).default(30),
    OTP_TTL_HOURS: z.coerce.number().int().min(1).max(168).default(72),
    BCRYPT_ROUNDS: z.coerce.number().int().min(4).max(15).default(12),
    /** Key for one-time-password hashes. Changing it invalidates every OTP not yet used. */
    OTP_SECRET: z.string().min(32, 'OTP_SECRET must be at least 32 characters').default('dev-only-otp-secret-change-me-0000000000'),
    /**
     * How many proxies sit in front of the API, so the real client IP is used for rate limits,
     * lockout and the audit trail. 0/false: none. true/1: nginx or a load balancer.
     * 2: Vercel forwarding /api to Railway (Vercel, then Railway's edge).
     */
    TRUST_PROXY: z
      .string()
      .default('false')
      .transform((v) => (v === 'true' ? 1 : v === 'false' ? 0 : Number(v)))
      .pipe(z.number().int().min(0).max(5)),
    LOGIN_MAX_FAILURES: z.coerce.number().int().default(5),
    LOGIN_LOCK_MINUTES: z.coerce.number().int().default(15),

    SMS_PROVIDER: z.enum(['console', 'nigeriabulksms', 'none']).default('console'),
    EMAIL_PROVIDER: z.enum(['console', 'zeptomail', 'none']).default('console'),
    NIGERIA_BULK_SMS_BASE_URL: z.string().url().default('https://portal.nigeriabulksms.com'),
    NIGERIA_BULK_SMS_USERNAME: z.string().optional(),
    NIGERIA_BULK_SMS_PASSWORD: z.string().optional(),
    NIGERIA_BULK_SMS_SENDER_ID: z
      .string()
      .regex(/^[A-Za-z0-9 ]{1,11}$/, 'Sender ID is up to 11 letters or digits')
      .optional()
      .or(z.literal('')),
    ZEPTOMAIL_API_URL: z.string().url().default('https://api.zeptomail.com/v1.1/email'),
    ZEPTOMAIL_TOKEN: z.string().optional(),
    ZEPTOMAIL_FROM_ADDRESS: z.string().email().optional().or(z.literal('')),
    ZEPTOMAIL_FROM_NAME: z.string().default('Driver Logbook'),

    /** Private S3 bucket for odometer photos. Required in production; without it, photos go to PHOTO_DIR on this machine. */
    S3_BUCKET: z.string().trim().optional(),
    AWS_REGION: z.string().trim().optional(),
    AWS_ACCESS_KEY_ID: z.string().trim().optional(),
    AWS_SECRET_ACCESS_KEY: z.string().trim().optional(),
    PHOTO_DIR: z.string().default('.photos'),

    APP_TIMEZONE: z.string().default('Africa/Lagos'),

    /** Serve a built web app from this process too, on one port (to check a production build locally). Unset in deployments: Vercel or nginx serve the web app. */
    WEB_DIST_DIR: z.string().optional(),
    /** Apply database migrations before accepting requests (set on Railway). */
    MIGRATE_ON_BOOT: bool,
  })
  .superRefine((env, ctx) => {
    if (env.SMS_PROVIDER === 'nigeriabulksms') {
      for (const k of ['NIGERIA_BULK_SMS_USERNAME', 'NIGERIA_BULK_SMS_PASSWORD', 'NIGERIA_BULK_SMS_SENDER_ID'] as const) {
        if (!env[k]) ctx.addIssue({ code: 'custom', path: [k], message: `${k} is required when SMS_PROVIDER=nigeriabulksms` });
      }
    }
    if (env.EMAIL_PROVIDER === 'zeptomail') {
      for (const k of ['ZEPTOMAIL_TOKEN', 'ZEPTOMAIL_FROM_ADDRESS'] as const) {
        if (!env[k]) ctx.addIssue({ code: 'custom', path: [k], message: `${k} is required when EMAIL_PROVIDER=zeptomail` });
      }
    }
    if (env.S3_BUCKET) {
      for (const k of ['AWS_REGION', 'AWS_ACCESS_KEY_ID', 'AWS_SECRET_ACCESS_KEY'] as const) {
        if (!env[k]) ctx.addIssue({ code: 'custom', path: [k], message: `${k} is required when S3_BUCKET is set` });
      }
    }
    if (env.NODE_ENV === 'production') {
      if (!env.S3_BUCKET) ctx.addIssue({ code: 'custom', path: ['S3_BUCKET'], message: 'S3_BUCKET is required in production (odometer photos)' });
      if (!env.COOKIE_SECURE) ctx.addIssue({ code: 'custom', path: ['COOKIE_SECURE'], message: 'COOKIE_SECURE must be true in production' });
      if (env.OTP_SECRET.startsWith('dev-only-'))
        ctx.addIssue({ code: 'custom', path: ['OTP_SECRET'], message: 'set OTP_SECRET to a random value in production' });
      if (env.SMS_PROVIDER === 'console' || env.EMAIL_PROVIDER === 'console')
        ctx.addIssue({ code: 'custom', path: ['SMS_PROVIDER'], message: 'console providers are not allowed in production' });
    }
  });

export type Env = z.infer<typeof schema>;

function load(): Env {
  const parsed = schema.safeParse(process.env);
  if (!parsed.success) {
    const lines = parsed.error.issues.map((i) => `  ${i.path.join('.')}: ${i.message}`);
    throw new Error(`Invalid environment:\n${lines.join('\n')}`);
  }
  return parsed.data;
}

export const env = load();
export const isTest = env.NODE_ENV === 'test';
export const isProd = env.NODE_ENV === 'production';
