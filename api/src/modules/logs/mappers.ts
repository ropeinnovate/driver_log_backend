import type { DailyLog, Trip } from '@logbook/shared';
import { iso } from '../../lib/time.js';

export const num = (v: unknown) => (v == null ? 0 : Number(v));

export function mapTrip(r: any): Trip {
  return {
    id: r.id,
    dailyLogId: r.daily_log_id,
    seq: r.seq,
    tripTime: iso(r.trip_time)!,
    fromLocation: r.from_location,
    toLocation: r.to_location,
    purpose: r.purpose,
    startKm: r.start_km,
    endKm: r.end_km,
    distanceKm: r.distance_km,
    fuelBoughtL: r.fuel_bought_l == null ? null : Number(r.fuel_bought_l),
    fuelUsedL: num(r.fuel_used_l),
    tankEighths: r.tank_eighths,
    startKmMismatch: !!r.start_km_mismatch,
    confirmedAt: iso(r.confirmed_at)!,
    syncedAt: iso(r.synced_at)!,
  };
}

export function mapLog(r: any, trips?: any[]): DailyLog {
  return {
    id: r.id,
    driverId: r.driver_id,
    driverName: r.driver_name,
    vehicleId: r.vehicle_id,
    plateNumber: r.plate_number,
    clientId: r.client_id,
    logDate: r.log_date,
    odometerStart: r.odometer_start,
    startTankEighths: r.start_tank_eighths,
    tankCapacityL: num(r.tank_capacity_l),
    vehicleCondition: r.vehicle_condition,
    remarks: r.remarks,
    status: r.status,
    source: r.source,
    odometerMismatch: !!r.odometer_mismatch,
    totalKm: num(r.total_km),
    totalFuelBoughtL: num(r.total_fuel_bought_l),
    totalFuelUsedL: num(r.total_fuel_used_l),
    tripCount: num(r.trip_count),
    submittedAt: iso(r.submitted_at),
    createdAt: iso(r.created_at)!,
    ...(trips ? { trips: trips.map(mapTrip) } : {}),
  };
}
