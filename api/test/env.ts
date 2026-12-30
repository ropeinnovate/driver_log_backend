// Loaded before every test file (vitest setupFiles), before app modules read the environment.
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const envFile = resolve(__dirname, '../.env');
if (existsSync(envFile)) process.loadEnvFile(envFile);
process.env.NODE_ENV = 'test';
process.env.SMS_PROVIDER = 'console';
process.env.EMAIL_PROVIDER = 'console';
process.env.BCRYPT_ROUNDS = '4';
process.env.COOKIE_SECURE = 'false';
// Never a real bucket: photos go to a temporary folder
process.env.S3_BUCKET = '';
process.env.PHOTO_DIR = join(tmpdir(), 'driver-logbook-test-photos');
process.env.APP_TIMEZONE ??= 'Africa/Lagos';
