import type { Knex } from 'knex';

/**
 * Adds the super admin role. Only a super admin can bulk-upload drivers,
 * vehicles and clients, and create or lock admin accounts.
 * Existing admins stay ordinary admins; promote one with the CLI or SQL.
 */
export async function up(knex: Knex) {
  await knex.raw("ALTER TABLE users MODIFY role ENUM('driver', 'admin', 'super_admin') NOT NULL");
}

export async function down(knex: Knex) {
  await knex('users').where({ role: 'super_admin' }).update({ role: 'admin' });
  await knex.raw("ALTER TABLE users MODIFY role ENUM('driver', 'admin') NOT NULL");
}
