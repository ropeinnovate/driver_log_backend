// Loaded before every test file (vitest setupFiles), before app modules read the environment.
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';

const envFile = resolve(__dirname, '../.env');
if (existsSync(envFile)) process.loadEnvFile(envFile);
process.env.NODE_ENV = 'test';
process.env.SMS_PROVIDER = 'console';
process.env.EMAIL_PROVIDER = 'console';
process.env.BCRYPT_ROUNDS = '4';
process.env.COOKIE_SECURE = 'false';
process.env.APP_TIMEZONE ??= 'Africa/Lagos';
