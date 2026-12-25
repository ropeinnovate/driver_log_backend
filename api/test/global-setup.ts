// Creates the test database (if needed) and runs migrations once per test run.
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';

export default async function setup() {
  const envFile = resolve(__dirname, '../.env');
  if (existsSync(envFile)) process.loadEnvFile(envFile);
  process.env.NODE_ENV = 'test';
  const { default: knexFactory } = await import('knex');
  const name = process.env.DB_NAME_TEST ?? 'driver_logbook_test';
  if (!/^[A-Za-z0-9_]+$/.test(name) || !name.includes('test')) throw new Error(`Refusing to use "${name}" as the test database (name must contain "test")`);

  const server = knexFactory({
    client: 'mysql2',
    connection: { host: process.env.DB_HOST ?? '127.0.0.1', port: Number(process.env.DB_PORT ?? 3306), user: process.env.DB_USER ?? 'logbook', password: process.env.DB_PASSWORD ?? '' },
  });
  await server.raw(`DROP DATABASE IF EXISTS \`${name}\``);
  await server.raw(`CREATE DATABASE \`${name}\` CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_ai_ci`);
  await server.destroy();

  const { knexConfig } = await import('../src/db/knex.js');
  const { migrate } = await import('../src/db/migrator.js');
  const db = knexFactory(knexConfig(name));
  await migrate(db);
  await db.destroy();
}
