import type { DailyLog, OdometerPhoto, Trip, TripFlag } from '@logbook/shared';
import { iso } from '../../lib/time.js';

export const num = (v: unknown) => (v == null ? 0 : Number(v));

/** Needs the photo columns added by withPhotos(). */
function mapPhoto(r: any, side: 'start' | 'end'): OdometerPhoto | null {
  const id = r[`${side}_photo_id`];
  if (!id) return null;
  return { id, takenAt: iso(r[`${side}_photo_taken_at`])!, uploadedAt: iso(r[`${side}_photo_uploaded_at`])!, reused: !!r[`${side}_photo_reused`] };
}

export function tripFlags(r: any): TripFlag[] {
  const flags: TripFlag[] = [];
  if (r.gap_km > 0) flags.push('unrecorded_km');
  if (r.gap_km < 0) flags.push('reading_went_back');
  if (r.too_fast) flags.push('too_fast');
  if (r.photo_reused) flags.push('photo_reused');
  return flags;
}

export function mapTrip(r: any): Trip {
  return {
    id: r.id,
    dailyLogId: r.daily_log_id,
    seq: r.seq,
    tripTime: iso(r.trip_time)!,
    endTime: iso(r.end_time),
    durationMin: r.duration_min,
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
    gapKm: r.gap_km,
    flags: tripFlags(r),
    startPhoto: mapPhoto(r, 'start'),
    endPhoto: mapPhoto(r, 'end'),
    confirmedAt: iso(r.confirmed_at)!,
    syncedAt: iso(r.synced_at)!,
  };
}

export const workMinutes = (r: any): number | null =>
  r.work_start && r.work_end ? Math.floor((new Date(r.work_end).getTime() - new Date(r.work_start).getTime()) / 60_000) : null;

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
    drivingMin: num(r.driving_min),
    workStart: iso(r.work_start),
    workEnd: iso(r.work_end),
    workMin: workMinutes(r),
    lateSubmit: !!r.late_submit,
    flaggedTripCount: num(r.flagged_trip_count),
    submittedAt: iso(r.submitted_at),
    createdAt: iso(r.created_at)!,
    ...(trips ? { trips: trips.map(mapTrip) } : {}),
  };
}
