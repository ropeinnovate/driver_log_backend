import { estimateFuelUsedL as fuelUsed, round2, type DailyLog } from '@logbook/shared';
import type { Db, Trx } from '../../db/knex.js';
import { db } from '../../db/knex.js';
import { mapLog } from './mappers.js';

export { fuelUsed };

/**
 * Recomputes every derived value on a log and its trips: per-trip fuel used,
 * start-km mismatch flags, and the log's totals. Call inside the transaction
 * that changed the log or a trip. Trips are ordered by time, then entry order.
 */
export async function recomputeLog(trx: Trx, logId: string) {
  const log = await trx('daily_logs').where({ id: logId }).forUpdate().first();
  if (!log) return;
  const trips = await trx('trips').where({ daily_log_id: logId }).orderBy([{ column: 'trip_time' }, { column: 'seq' }]);

  let prevTank: number = log.start_tank_eighths;
  let prevEndKm: number = log.odometer_start;
  let totalKm = 0;
  let bought = 0;
  let used = 0;
  for (const t of trips) {
    const fuel = fuelUsed(prevTank, t.tank_eighths, Number(log.tank_capacity_l), t.fuel_bought_l == null ? null : Number(t.fuel_bought_l));
    const mismatch = t.start_km !== prevEndKm;
    if (Number(t.fuel_used_l) !== fuel || !!t.start_km_mismatch !== mismatch) {
      await trx('trips').where({ id: t.id }).update({ fuel_used_l: fuel, start_km_mismatch: mismatch });
    }
    totalKm += t.end_km - t.start_km;
    bought += t.fuel_bought_l == null ? 0 : Number(t.fuel_bought_l);
    used += fuel;
    prevTank = t.tank_eighths;
    prevEndKm = t.end_km;
  }
  await trx('daily_logs')
    .where({ id: logId })
    .update({ total_km: totalKm, total_fuel_bought_l: round2(bought), total_fuel_used_l: round2(used), trip_count: trips.length });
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

export const logSelect = (conn: Db) =>
  conn('daily_logs as l')
    .join('users as u', 'u.id', 'l.driver_id')
    .join('vehicles as v', 'v.id', 'l.vehicle_id')
    .select('l.*', 'u.name as driver_name', 'v.plate_number');

export async function loadLog(logId: string, conn: Db = db, withTrips = true): Promise<DailyLog | null> {
  const row = await logSelect(conn).where('l.id', logId).first();
  if (!row) return null;
  const trips = withTrips ? await conn('trips').where({ daily_log_id: logId }).orderBy([{ column: 'trip_time' }, { column: 'seq' }]) : undefined;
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
