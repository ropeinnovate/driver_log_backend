import type { Knex } from 'knex';

/**
 * Initial schema. Sized for 1,000+ drivers and 5 years of logs
 * (~1.8M daily logs, several million trips). Trips carry copies of the
 * log's driver, vehicle, client and date so every admin filter hits an
 * index on one table without joins.
 */
export async function up(knex: Knex): Promise<void> {
  await knex.schema.createTable('clients', (t) => {
    t.increments('id').primary();
    t.string('name', 120).notNullable().unique();
    t.timestamp('created_at').notNullable().defaultTo(knex.fn.now());
    t.timestamp('updated_at').notNullable().defaultTo(knex.raw('CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP'));
  });

  await knex.schema.createTable('users', (t) => {
    t.increments('id').primary();
    t.string('name', 120).notNullable();
    t.string('phone', 20).notNullable().unique();
    t.string('email', 190).nullable();
    t.enum('role', ['driver', 'admin']).notNullable();
    t.string('password_hash', 100).nullable();
    t.string('otp_hash', 100).nullable();
    t.dateTime('otp_expires_at').nullable();
    t.boolean('must_change_password').notNullable().defaultTo(true);
    t.boolean('active').notNullable().defaultTo(true);
    t.integer('failed_login_count').unsigned().notNullable().defaultTo(0);
    t.dateTime('locked_until').nullable();
    t.dateTime('last_login_at').nullable();
    t.dateTime('password_changed_at').nullable();
    t.timestamp('created_at').notNullable().defaultTo(knex.fn.now());
    t.timestamp('updated_at').notNullable().defaultTo(knex.raw('CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP'));
    t.index(['role', 'active']);
    t.index(['name']);
  });

  await knex.schema.createTable('sessions', (t) => {
    t.increments('id').primary();
    t.integer('user_id').unsigned().notNullable().references('users.id').onDelete('CASCADE');
    t.specificType('token_hash', 'char(64)').notNullable().unique();
    // 'full' = normal session; 'password_change' = logged in with a one-time password
    t.enum('scope', ['full', 'password_change']).notNullable();
    t.dateTime('expires_at').notNullable();
    t.dateTime('last_seen_at').notNullable();
    t.string('ip', 45).nullable();
    t.string('user_agent', 255).nullable();
    t.timestamp('created_at').notNullable().defaultTo(knex.fn.now());
    t.index(['user_id']);
    t.index(['expires_at']);
  });

  await knex.schema.createTable('vehicles', (t) => {
    t.increments('id').primary();
    t.string('plate_number', 20).notNullable().unique();
    t.integer('client_id').unsigned().notNullable().references('clients.id');
    t.decimal('tank_capacity_l', 6, 2).notNullable();
    t.integer('last_odometer_km').unsigned().nullable();
    t.boolean('active').notNullable().defaultTo(true);
    t.timestamp('created_at').notNullable().defaultTo(knex.fn.now());
    t.timestamp('updated_at').notNullable().defaultTo(knex.raw('CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP'));
    t.index(['client_id', 'active']);
  });

  await knex.schema.createTable('drivers', (t) => {
    t.integer('user_id').unsigned().primary().references('users.id').onDelete('CASCADE');
    t.string('staff_id', 40).nullable().unique();
    t.integer('client_id').unsigned().notNullable().references('clients.id');
    t.integer('vehicle_id').unsigned().nullable().references('vehicles.id');
    t.boolean('active').notNullable().defaultTo(true);
    t.timestamp('created_at').notNullable().defaultTo(knex.fn.now());
    t.timestamp('updated_at').notNullable().defaultTo(knex.raw('CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP'));
    t.index(['client_id']);
  });
  // One vehicle, one active driver: enforced by the database, not just the app.
  // NULLs (inactive driver or no vehicle) are allowed to repeat in a UNIQUE index.
  await knex.raw(
    'ALTER TABLE drivers ADD COLUMN active_vehicle_id INT UNSIGNED GENERATED ALWAYS AS (IF(active, vehicle_id, NULL)) STORED, ADD UNIQUE INDEX drivers_active_vehicle_unique (active_vehicle_id)',
  );

  await knex.schema.createTable('daily_logs', (t) => {
    t.uuid('id').primary(); // generated on the phone, so retries and offline sync never duplicate
    t.integer('driver_id').unsigned().notNullable().references('drivers.user_id');
    t.integer('vehicle_id').unsigned().notNullable().references('vehicles.id');
    t.integer('client_id').unsigned().notNullable().references('clients.id');
    t.date('log_date').notNullable();
    t.integer('odometer_start').unsigned().notNullable();
    t.tinyint('start_tank_eighths').unsigned().notNullable();
    t.decimal('tank_capacity_l', 6, 2).notNullable(); // snapshot, so later vehicle edits do not rewrite history
    t.string('vehicle_condition', 500).nullable();
    t.string('remarks', 1000).nullable();
    t.enum('status', ['open', 'submitted']).notNullable().defaultTo('open');
    t.enum('source', ['app', 'paper']).notNullable().defaultTo('app');
    t.integer('entered_by').unsigned().nullable().references('users.id');
    t.boolean('odometer_mismatch').notNullable().defaultTo(false);
    t.integer('total_km').unsigned().notNullable().defaultTo(0);
    t.decimal('total_fuel_bought_l', 8, 2).notNullable().defaultTo(0);
    t.decimal('total_fuel_used_l', 8, 2).notNullable().defaultTo(0);
    t.smallint('trip_count').unsigned().notNullable().defaultTo(0);
    t.dateTime('submitted_at').nullable();
    t.timestamp('created_at').notNullable().defaultTo(knex.fn.now());
    t.timestamp('updated_at').notNullable().defaultTo(knex.raw('CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP'));
    t.unique(['driver_id', 'log_date']);
    t.index(['log_date']);
    t.index(['vehicle_id', 'log_date']);
    t.index(['client_id', 'log_date']);
    t.index(['status', 'log_date']);
  });

  await knex.schema.createTable('trips', (t) => {
    t.uuid('id').primary();
    t.uuid('daily_log_id').notNullable().references('daily_logs.id').onDelete('CASCADE');
    t.smallint('seq').unsigned().notNullable();
    // Copied from the log so filters need no join
    t.integer('driver_id').unsigned().notNullable();
    t.integer('vehicle_id').unsigned().notNullable();
    t.integer('client_id').unsigned().notNullable();
    t.date('log_date').notNullable();
    t.dateTime('trip_time').notNullable();
    t.string('from_location', 150).notNullable();
    t.string('to_location', 150).notNullable();
    t.string('purpose', 255).notNullable();
    t.integer('start_km').unsigned().notNullable();
    t.integer('end_km').unsigned().notNullable();
    t.decimal('fuel_bought_l', 6, 2).nullable();
    t.tinyint('tank_eighths').unsigned().notNullable();
    t.decimal('fuel_used_l', 6, 2).notNullable().defaultTo(0);
    t.boolean('start_km_mismatch').notNullable().defaultTo(false);
    t.dateTime('confirmed_at').notNullable();
    t.dateTime('synced_at').notNullable();
    t.timestamp('created_at').notNullable().defaultTo(knex.fn.now());
    t.timestamp('updated_at').notNullable().defaultTo(knex.raw('CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP'));
    t.unique(['daily_log_id', 'seq']);
    t.index(['log_date']);
    t.index(['driver_id', 'log_date']);
    t.index(['vehicle_id', 'log_date']);
    t.index(['client_id', 'log_date']);
  });
  await knex.raw(
    'ALTER TABLE trips ADD COLUMN distance_km INT UNSIGNED GENERATED ALWAYS AS (end_km - start_km) STORED AFTER end_km, ADD CONSTRAINT trips_km_order CHECK (end_km >= start_km), ADD CONSTRAINT trips_tank_range CHECK (tank_eighths <= 8)',
  );
  await knex.raw('ALTER TABLE trips ADD INDEX trips_distance (distance_km)');
  // Place and purpose filters use LIKE '%term%' within the indexed date range.
  // FULLTEXT was not used: it ignores words under 3 letters and stopwords, so
  // "contains" searches would silently miss rows.
  await knex.raw('ALTER TABLE daily_logs ADD CONSTRAINT logs_tank_range CHECK (start_tank_eighths <= 8)');

  await knex.schema.createTable('audit_log', (t) => {
    t.bigIncrements('id').primary();
    t.integer('actor_user_id').unsigned().nullable();
    t.string('action', 60).notNullable();
    t.string('entity_type', 40).notNullable();
    t.string('entity_id', 64).nullable();
    t.json('before').nullable();
    t.json('after').nullable();
    t.string('ip', 45).nullable();
    t.timestamp('created_at').notNullable().defaultTo(knex.fn.now());
    t.index(['entity_type', 'entity_id']);
    t.index(['actor_user_id']);
    t.index(['created_at']);
    t.index(['action']);
  });

  await knex.schema.createTable('upload_batches', (t) => {
    t.increments('id').primary();
    t.string('type', 20).notNullable();
    t.string('status', 20).notNullable();
    t.string('file_name', 255).notNullable();
    t.integer('row_count').unsigned().notNullable();
    t.json('rows').notNullable(); // parsed rows, kept until commit
    t.json('errors').notNullable();
    t.json('result').nullable();
    t.integer('created_by').unsigned().notNullable().references('users.id');
    t.dateTime('committed_at').nullable();
    t.timestamp('created_at').notNullable().defaultTo(knex.fn.now());
  });

  await knex.schema.createTable('message_deliveries', (t) => {
    t.bigIncrements('id').primary();
    t.integer('user_id').unsigned().notNullable().references('users.id').onDelete('CASCADE');
    t.integer('upload_batch_id').unsigned().nullable().references('upload_batches.id');
    t.enum('channel', ['sms', 'email']).notNullable();
    t.string('purpose', 30).notNullable(); // 'otp'
    t.enum('status', ['pending', 'sent', 'failed']).notNullable();
    t.string('provider', 30).notNullable();
    t.string('provider_ref', 120).nullable();
    t.string('error', 500).nullable();
    t.timestamp('created_at').notNullable().defaultTo(knex.fn.now());
    t.timestamp('updated_at').notNullable().defaultTo(knex.raw('CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP'));
    t.index(['user_id']);
    t.index(['upload_batch_id', 'status']);
  });
}

export async function down(knex: Knex): Promise<void> {
  for (const table of ['message_deliveries', 'upload_batches', 'audit_log', 'trips', 'daily_logs', 'drivers', 'vehicles', 'sessions', 'users', 'clients']) {
    await knex.schema.dropTableIfExists(table);
  }
}
