import type { Knex } from 'knex';
import * as m001 from './migrations/001_initial.js';
import * as m002 from './migrations/002_super_admin.js';
import * as m003 from './migrations/003_trip_photos_and_times.js';

/**
 * Migrations are imported statically instead of read from a folder, so the
 * same code runs under tsx in development and from the bundled dist/ build.
 * Add new migrations to this list in order.
 */
const migrations: Record<string, Knex.Migration> = {
  '001_initial': m001,
  '002_super_admin': m002,
  '003_trip_photos_and_times': m003,
};

export const migrationSource: Knex.MigrationSource<string> = {
  getMigrations: async () => Object.keys(migrations),
  getMigrationName: (name) => name,
  getMigration: async (name) => migrations[name],
};

export const migrate = (knex: Knex) => knex.migrate.latest({ migrationSource });
export const rollback = (knex: Knex) => knex.migrate.rollback({ migrationSource }, true);
