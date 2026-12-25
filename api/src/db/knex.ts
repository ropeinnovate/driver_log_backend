import knexFactory, { type Knex } from 'knex';
import { env, isTest } from '../config/env.js';

export function knexConfig(database = isTest ? env.DB_NAME_TEST : env.DB_NAME): Knex.Config {
  return {
    client: 'mysql2',
    connection: {
      host: env.DB_HOST,
      port: env.DB_PORT,
      user: env.DB_USER,
      password: env.DB_PASSWORD,
      database,
      // Store and read every DATETIME as UTC.
      timezone: 'Z',
      // DATE columns come back as 'YYYY-MM-DD' strings (no timezone shifting); DATETIME stays a Date.
      typeCast: (field: any, next: () => unknown) => (field.type === 'DATE' ? field.string() : next()),
      supportBigNumbers: true,
      decimalNumbers: true,
      charset: 'utf8mb4',
      ssl: env.DB_SSL ? { rejectUnauthorized: env.DB_SSL_VERIFY } : undefined,
    },
    pool: {
      min: 0,
      max: 10,
      afterCreate: (conn: any, done: (err: Error | null, conn: unknown) => void) => {
        conn.query("SET time_zone = '+00:00'", (err: Error | null) => done(err, conn));
      },
    },
  };
}

export const db = knexFactory(knexConfig());

export type Trx = Knex.Transaction;
export type Db = Knex | Knex.Transaction;
