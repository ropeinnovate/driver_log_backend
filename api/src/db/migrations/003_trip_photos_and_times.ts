import type { Knex } from 'knex';

/**
 * Odometer photos, trip end times, working hours and fraud flags.
 *
 * - vehicles.preset_odometer_km: the reading an admin set. Only an admin changes it;
 *   last_odometer_km keeps moving forward with submitted logs.
 * - odometer_photos: one row per photo. The file itself is in storage (S3).
 * - trips: trip_time is the start time; end_time is new. Trips from before this
 *   migration, and paper trips, may have no end time or photos.
 */
export async function up(knex: Knex): Promise<void> {
  await knex.schema.alterTable('vehicles', (t) => {
    t.integer('preset_odometer_km').unsigned().nullable().after('last_odometer_km');
  });
  await knex('vehicles').update({ preset_odometer_km: knex.ref('last_odometer_km') });

  await knex.schema.createTable('odometer_photos', (t) => {
    t.uuid('id').primary(); // generated on the phone, so a retried upload never duplicates
    t.integer('driver_id').unsigned().notNullable().references('drivers.user_id');
    t.string('storage_key', 200).notNullable();
    t.string('content_type', 40).notNullable();
    t.integer('size_bytes').unsigned().notNullable();
    t.specificType('sha256', 'char(64)').notNullable();
    t.boolean('reused').notNullable().defaultTo(false); // the same picture was sent before under another id
    t.dateTime('taken_at').notNullable(); // the phone's clock
    t.timestamp('uploaded_at').notNullable().defaultTo(knex.fn.now()); // the server's clock
    t.index(['sha256']);
    t.index(['driver_id', 'uploaded_at']);
  });

  await knex.schema.alterTable('trips', (t) => {
    t.dateTime('end_time').nullable().after('trip_time');
    t.uuid('start_photo_id').nullable().unique().references('odometer_photos.id');
    t.uuid('end_photo_id').nullable().unique().references('odometer_photos.id');
    t.integer('gap_km').notNullable().defaultTo(0); // start km minus the reading before it: above 0 = km nobody recorded
    t.boolean('too_fast').notNullable().defaultTo(false);
    t.boolean('photo_reused').notNullable().defaultTo(false);
  });
  await knex.raw(
    'ALTER TABLE trips ADD COLUMN duration_min INT GENERATED ALWAYS AS (TIMESTAMPDIFF(MINUTE, trip_time, end_time)) STORED AFTER end_time, ADD CONSTRAINT trips_time_order CHECK (end_time IS NULL OR end_time >= trip_time)',
  );

  await knex.schema.alterTable('daily_logs', (t) => {
    t.boolean('odometer_start_auto').notNullable().defaultTo(false); // taken from the last recorded reading, not typed by the driver
    t.integer('driving_min').unsigned().notNullable().defaultTo(0);
    t.dateTime('work_start').nullable();
    t.dateTime('work_end').nullable();
    t.boolean('late_submit').notNullable().defaultTo(false);
    t.smallint('flagged_trip_count').unsigned().notNullable().defaultTo(0);
  });

  // Fill the new figures for trips recorded before this migration
  await knex.raw(`
    UPDATE trips t
    JOIN (
      SELECT x.id, CAST(x.start_km AS SIGNED) - CAST(COALESCE(LAG(x.end_km) OVER (PARTITION BY x.daily_log_id ORDER BY x.trip_time, x.seq), l.odometer_start) AS SIGNED) AS gap
      FROM trips x JOIN daily_logs l ON l.id = x.daily_log_id
    ) g ON g.id = t.id
    SET t.gap_km = g.gap`);
  await knex.raw('UPDATE daily_logs l SET l.flagged_trip_count = (SELECT COUNT(*) FROM trips t WHERE t.daily_log_id = l.id AND t.gap_km <> 0)');
}

export async function down(knex: Knex): Promise<void> {
  await knex.schema.alterTable('daily_logs', (t) => {
    t.dropColumns('odometer_start_auto', 'driving_min', 'work_start', 'work_end', 'late_submit', 'flagged_trip_count');
  });
  await knex.raw('ALTER TABLE trips DROP CONSTRAINT trips_time_order, DROP COLUMN duration_min');
  await knex.schema.alterTable('trips', (t) => {
    t.dropForeign(['start_photo_id']);
    t.dropForeign(['end_photo_id']);
  });
  await knex.schema.alterTable('trips', (t) => {
    t.dropColumns('end_time', 'start_photo_id', 'end_photo_id', 'gap_km', 'too_fast', 'photo_reused');
  });
  await knex.schema.dropTable('odometer_photos');
  await knex.schema.alterTable('vehicles', (t) => {
    t.dropColumn('preset_odometer_km');
  });
}
