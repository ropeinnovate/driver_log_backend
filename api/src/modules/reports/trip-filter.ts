import type { Knex } from 'knex';
import type { TripFilters } from '@logbook/shared';

const escapeLike = (s: string) => s.replace(/[\\%_]/g, (c) => `\\${c}`);

/**
 * The single place admin trip filters are turned into SQL. The trip list, the
 * CSV export and the summary report all call this, so the export always
 * contains exactly the rows the admin filtered on screen.
 *
 * Expects trips aliased `t` joined to daily_logs aliased `l`.
 */
export function applyTripFilters(qb: Knex.QueryBuilder, f: TripFilters): Knex.QueryBuilder {
  if (f.dateFrom) qb.where('t.log_date', '>=', f.dateFrom);
  if (f.dateTo) qb.where('t.log_date', '<=', f.dateTo);
  if (f.driverIds?.length) qb.whereIn('t.driver_id', f.driverIds);
  if (f.vehicleIds?.length) qb.whereIn('t.vehicle_id', f.vehicleIds);
  if (f.clientId) qb.where('t.client_id', f.clientId);
  if (f.from) qb.whereRaw("t.from_location LIKE ? ESCAPE '\\\\'", [`%${escapeLike(f.from)}%`]);
  if (f.to) qb.whereRaw("t.to_location LIKE ? ESCAPE '\\\\'", [`%${escapeLike(f.to)}%`]);
  if (f.purpose) qb.whereRaw("t.purpose LIKE ? ESCAPE '\\\\'", [`%${escapeLike(f.purpose)}%`]);
  if (f.distanceMin != null) qb.where('t.distance_km', '>=', f.distanceMin);
  if (f.distanceMax != null) qb.where('t.distance_km', '<=', f.distanceMax);
  // A trip with no fuel bought counts as 0 L, so "fuel bought 0–0" finds trips without refuelling.
  if (f.fuelBoughtMin != null) qb.whereRaw('COALESCE(t.fuel_bought_l, 0) >= ?', [f.fuelBoughtMin]);
  if (f.fuelBoughtMax != null) qb.whereRaw('COALESCE(t.fuel_bought_l, 0) <= ?', [f.fuelBoughtMax]);
  if (f.fuelUsedMin != null) qb.where('t.fuel_used_l', '>=', f.fuelUsedMin);
  if (f.fuelUsedMax != null) qb.where('t.fuel_used_l', '<=', f.fuelUsedMax);
  if (f.tankMin != null) qb.where('t.tank_eighths', '>=', f.tankMin);
  if (f.tankMax != null) qb.where('t.tank_eighths', '<=', f.tankMax);
  if (f.status) qb.where('l.status', f.status);
  if (f.source) qb.where('l.source', f.source);
  if (f.flagged === 'true') qb.where((q) => q.where('t.start_km_mismatch', true).orWhere('t.too_fast', true).orWhere('t.photo_reused', true).orWhere('l.odometer_mismatch', true));
  if (f.flagged === 'false') qb.where({ 't.start_km_mismatch': false, 't.too_fast': false, 't.photo_reused': false, 'l.odometer_mismatch': false });
  return qb;
}

/** Same idea for the daily-log list (subset of filters that apply to a whole log). */
export function applyLogFilters(qb: Knex.QueryBuilder, f: TripFilters): Knex.QueryBuilder {
  if (f.dateFrom) qb.where('l.log_date', '>=', f.dateFrom);
  if (f.dateTo) qb.where('l.log_date', '<=', f.dateTo);
  if (f.driverIds?.length) qb.whereIn('l.driver_id', f.driverIds);
  if (f.vehicleIds?.length) qb.whereIn('l.vehicle_id', f.vehicleIds);
  if (f.clientId) qb.where('l.client_id', f.clientId);
  if (f.status) qb.where('l.status', f.status);
  if (f.source) qb.where('l.source', f.source);
  if (f.distanceMin != null) qb.where('l.total_km', '>=', f.distanceMin);
  if (f.distanceMax != null) qb.where('l.total_km', '<=', f.distanceMax);
  if (f.fuelBoughtMin != null) qb.where('l.total_fuel_bought_l', '>=', f.fuelBoughtMin);
  if (f.fuelBoughtMax != null) qb.where('l.total_fuel_bought_l', '<=', f.fuelBoughtMax);
  if (f.fuelUsedMin != null) qb.where('l.total_fuel_used_l', '>=', f.fuelUsedMin);
  if (f.fuelUsedMax != null) qb.where('l.total_fuel_used_l', '<=', f.fuelUsedMax);
  if (f.flagged === 'true') qb.where((q) => q.where('l.flagged_trip_count', '>', 0).orWhere('l.odometer_mismatch', true).orWhere('l.late_submit', true));
  if (f.flagged === 'false') qb.where({ 'l.flagged_trip_count': 0, 'l.odometer_mismatch': false, 'l.late_submit': false });
  return qb;
}
