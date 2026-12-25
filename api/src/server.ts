import { createApp } from './app.js';
import { env } from './config/env.js';
import { db } from './db/knex.js';
import { migrate } from './db/migrator.js';
import { logger } from './lib/logger.js';

// One process does everything on hosts like Railway: migrate, then serve.
if (env.MIGRATE_ON_BOOT) {
  const [batch, names] = await migrate(db);
  logger.info(names.length ? `Migrations applied (batch ${batch}): ${names.join(', ')}` : 'Database up to date');
}

const app = createApp();
const server = app.listen(env.PORT, () => logger.info(`API listening on :${env.PORT} (${env.NODE_ENV})`));

// Remove expired sessions once an hour
const sweep = setInterval(() => {
  db('sessions').where('expires_at', '<', new Date()).delete().catch((err) => logger.warn({ err }, 'session sweep failed'));
}, 3_600_000);

async function shutdown(signal: string) {
  logger.info(`${signal} received, shutting down`);
  clearInterval(sweep);
  server.close(async () => {
    await db.destroy();
    process.exit(0);
  });
  setTimeout(() => process.exit(1), 10_000).unref();
}
process.on('SIGTERM', () => void shutdown('SIGTERM'));
process.on('SIGINT', () => void shutdown('SIGINT'));
