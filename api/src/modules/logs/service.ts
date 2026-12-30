import type { Knex } from 'knex';
import { LATE_SUBMIT_HOURS, MAX_AVG_KMH, estimateFuelUsedL as fuelUsed, round2, type DailyLog } from '@logbook/shared';
import type { Db, Trx } from '../../db/knex.js';
import { db } from '../../db/knex.js';
import { todayLocal } from '../../lib/time.js';
import { mapLog } from './mappers.js';

export { fuelUsed };

/** Adds each trip's two odometer photos. Expects trips aliased `t`. */
export const withPhotos = (qb: Knex.QueryBuilder) =>
  qb
    .leftJoin('odometer_photos as sp', 'sp.id', 't.start_photo_id')
    .leftJoin('odometer_photos as ep', 'ep.id', 't.end_photo_id')
    .select(
      'sp.taken_at as start_photo_taken_at', 'sp.uploaded_at as start_photo_uploaded_at', 'sp.reused as start_photo_reused',
      'ep.taken_at as end_photo_taken_at', 'ep.uploaded_at as end_photo_uploaded_at', 'ep.reused as end_photo_reused',
    );

const tripsOfLog = (conn: Db, logId: string) =>
  withPhotos(conn('trips as t').where('t.daily_log_id', logId).select('t.*')).orderBy([{ column: 't.trip_time' }, { column: 't.seq' }]);

/** 1 km is allowed for rounding: the odometer may tick over just after the trip starts. */
const isTooFast = (km: number, start: Date, end: Date | null) =>
  !!end && km - 1 > (MAX_AVG_KMH * (end.getTime() - start.getTime())) / 3_600_000;

/**
 * The working day runs from the first trip's start to the submit. If the driver only submitted
 * on a later day, well after the last trip, it ends with that trip, so a night at home is not
 * counted as work. Paper logs are typed in by an admin, so they also end with the last trip.
 */
function workingDay(log: any, trips: any[]) {
  if (log.status !== 'submitted' || !log.submitted_at || !trips.length) return { work_start: null, work_end: null, late_submit: false };
  const start: Date = trips[0].trip_time;
  const lastTrip = new Date(Math.max(...trips.map((t) => (t.end_time ?? t.trip_time).getTime())));
  if (log.source === 'paper') return { work_start: start, work_end: trips.every((t) => t.end_time) ? lastTrip : null, late_submit: false };
  const submitted: Date = log.submitted_at;
  const late = todayLocal(submitted) > log.log_date && submitted.getTime() - lastTrip.getTime() > LATE_SUBMIT_HOURS * 3_600_000;
  return { work_start: start, work_end: late || submitted < lastTrip ? lastTrip : submitted, late_submit: late };
}

/**
 * Recomputes every derived value on a log and its trips: per-trip fuel used,
 * the fraud flags, working hours, and the log's totals. Call inside the transaction
 * that changed the log or a trip. Trips are ordered by time, then entry order.
 */
export async function recomputeLog(trx: Trx, logId: string) {
  const log = await trx('daily_logs').where({ id: logId }).forUpdate().first();
  if (!log) return;
  const trips = await tripsOfLog(trx, logId);

  let prevTank: number = log.start_tank_eighths;
  let prevEndKm: number = log.odometer_start;
  let totalKm = 0;
  let bought = 0;
  let used = 0;
  let drivingMin = 0;
  let flagged = 0;
  for (const t of trips) {
    const fuel = fuelUsed(prevTank, t.tank_eighths, Number(log.tank_capacity_l), t.fuel_bought_l == null ? null : Number(t.fuel_bought_l));
    const gap = t.start_km - prevEndKm;
    const tooFast = isTooFast(t.end_km - t.start_km, t.trip_time, t.end_time);
    const reused = !!t.start_photo_reused || !!t.end_photo_reused;
    if (Number(t.fuel_used_l) !== fuel || !!t.start_km_mismatch !== (gap !== 0) || t.gap_km !== gap || !!t.too_fast !== tooFast || !!t.photo_reused !== reused) {
      await trx('trips').where({ id: t.id }).update({ fuel_used_l: fuel, start_km_mismatch: gap !== 0, gap_km: gap, too_fast: tooFast, photo_reused: reused });
    }
    if (gap !== 0 || tooFast || reused) flagged++;
    drivingMin += t.duration_min ?? 0;
    totalKm += t.end_km - t.start_km;
    bought += t.fuel_bought_l == null ? 0 : Number(t.fuel_bought_l);
    used += fuel;
    prevTank = t.tank_eighths;
    prevEndKm = t.end_km;
  }
  await trx('daily_logs')
    .where({ id: logId })
    .update({ total_km: totalKm, total_fuel_bought_l: round2(bought), total_fuel_used_l: round2(used), trip_count: trips.length, driving_min: drivingMin, flagged_trip_count: flagged, ...workingDay(log, trips) });
}

/** Last known odometer and tank level for a vehicle: its latest trip, else the vehicle record. */
export async function vehicleLastReading(conn: Db, vehicleId: number, excludeLogId?: string) {
  const q = conn('trips').where({ vehicle_id: vehicleId }).orderBy([{ column: 'log_date', order: 'desc' }, { column: 'trip_time', order: 'desc' }]).first('end_km', 'tank_eighths');
  if (excludeLogId) q.whereNot({ daily_log_id: excludeLogId });
  const trip = await q;
  const vehicle = await conn('vehicles').where({ id: vehicleId }).first('last_odometer_km');
  const fromTrip = trip?.end_km ?? null;
  const fromVehicle = vehicle?.last_odometer_km ?? null;
  const odometer = fromTrip == null ? fromVehicle : fromVehicle == null ? fromTrip : Math.max(fromTrip, fromVehicle);
  return { odometer: odometer as number | null, tank: (trip?.tank_eighths ?? null) as number | null };
}

/**
 * The reading the vehicle should show at the start of a log on this date. Usually the last
 * recorded one; for a day being filled in late, the last one from before that day.
 */
export async function recordedReading(conn: Db, vehicleId: number, logDate: string): Promise<number | null> {
  const later = await conn('daily_logs').where({ vehicle_id: vehicleId }).where('log_date', '>', logDate).first('id');
  if (!later) return (await vehicleLastReading(conn, vehicleId)).odometer;
  const before = await conn('daily_logs').where({ vehicle_id: vehicleId }).where('log_date', '<', logDate).orderBy('log_date', 'desc').first('id');
  if (before) return logReading(conn, before.id);
  return (await conn('vehicles').where({ id: vehicleId }).first('preset_odometer_km'))?.preset_odometer_km ?? null;
}

export const logSelect = (conn: Db) =>
  conn('daily_logs as l')
    .join('users as u', 'u.id', 'l.driver_id')
    .join('vehicles as v', 'v.id', 'l.vehicle_id')
    .select('l.*', 'u.name as driver_name', 'v.plate_number');

export async function loadLog(logId: string, conn: Db = db, withTrips = true): Promise<DailyLog | null> {
  const row = await logSelect(conn).where('l.id', logId).first();
  if (!row) return null;
  const trips = withTrips ? await tripsOfLog(conn, logId) : undefined;
  return mapLog(row, trips);
}

export async function nextSeq(trx: Trx, logId: string): Promise<number> {
  const row = await trx('trips').where({ daily_log_id: logId }).max({ m: 'seq' }).first();
  return (row?.m ?? 0) + 1;
}

/** After submit (or an admin edit), move the vehicle's odometer forward if this log went further. */
export async function bumpVehicleOdometer(trx: Trx, vehicleId: number, logId: string) {
  const row = await trx('trips').where({ daily_log_id: logId }).max({ m: 'end_km' }).first();
  const log = await trx('daily_logs').where({ id: logId }).first('odometer_start');
  const reading = Math.max(row?.m ?? 0, log?.odometer_start ?? 0);
  await trx('vehicles')
    .where({ id: vehicleId })
    .where((q) => q.whereNull('last_odometer_km').orWhere('last_odometer_km', '<', reading))
    .update({ last_odometer_km: reading });
}

/** The reading a log leaves on the vehicle: its highest end km, or its odometer start if it has no trips. */
export async function logReading(trx: Db, logId: string): Promise<number> {
  const trip = await trx('trips').where({ daily_log_id: logId }).max({ m: 'end_km' }).first();
  const log = await trx('daily_logs').where({ id: logId }).first('odometer_start');
  return Math.max(trip?.m ?? 0, log?.odometer_start ?? 0);
}

/**
 * After an admin corrects or reopens a submitted log. `before` is the log's reading before the change.
 * If the vehicle's reading came from this log and no longer holds, the vehicle takes the reading
 * of its latest submitted log. A reading typed on the vehicle by an admin is left alone.
 */
export async function lowerVehicleOdometer(trx: Trx, vehicleId: number, logId: string, before: number) {
  const log = await trx('daily_logs').where({ id: logId }).first('status');
  if (log.status === 'submitted' && (await logReading(trx, logId)) >= before) return;
  const vehicle = await trx('vehicles').where({ id: vehicleId }).forUpdate().first('last_odometer_km');
  if (vehicle?.last_odometer_km !== before) return;
  const latest = await trx('daily_logs').where({ vehicle_id: vehicleId, status: 'submitted' }).orderBy([{ column: 'log_date', order: 'desc' }, { column: 'submitted_at', order: 'desc' }]).first('id');
  if (latest) await trx('vehicles').where({ id: vehicleId }).update({ last_odometer_km: await logReading(trx, latest.id) });
}

/**
 * After an admin correction: checks the odometer mismatch again on the vehicle's next log, and on this
 * one if its start changed. `before` is this log's reading before the change: if the next log's start
 * was taken from it automatically, that start is corrected too.
 */
export async function recheckMismatch(trx: Trx, vehicleId: number, logId: string, startChanged: boolean, before: number) {
  const columns = ['id', 'log_date', 'odometer_start', 'odometer_start_auto'] as const;
  const log = await trx('daily_logs').where({ id: logId }).first(...columns);
  const next = await trx('daily_logs').where({ vehicle_id: vehicleId }).where('log_date', '>', log.log_date).orderBy('log_date').first(...columns);
  for (const l of [startChanged ? log : null, next]) {
    if (!l) continue;
    if (l.odometer_start_auto) {
      const reading = await logReading(trx, logId);
      if (l === next && l.odometer_start === before && reading !== before) {
        await trx('daily_logs').where({ id: l.id }).update({ odometer_start: reading });
        await recomputeLog(trx, l.id);
      }
      continue;
    }
    const previous = await trx('daily_logs').where({ vehicle_id: vehicleId }).where('log_date', '<', l.log_date).orderBy('log_date', 'desc').first('id');
    if (!previous) continue; // the vehicle's first log: nothing to compare with
    await trx('daily_logs').where({ id: l.id }).update({ odometer_mismatch: (await logReading(trx, previous.id)) !== l.odometer_start });
  }
}
