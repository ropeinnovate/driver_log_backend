import { Router } from 'express';
import { z } from 'zod';
import type { Request } from 'express';
import type { Knex } from 'knex';
import {
  TANK_LABELS,
  adminLogPatch,
  adminTripPatch,
  pageQuery,
  summaryQuery,
  tripFilters,
  type AdminTripRow,
  type SummaryResponse,
  type SummaryRow,
  type TripFlag,
} from '@logbook/shared';
import { db } from '../../db/knex.js';
import { env } from '../../config/env.js';
import { badRequest, notFound } from '../../lib/errors.js';
import { iso } from '../../lib/time.js';
import { parseBody, parseQuery } from '../../middleware/validate.js';
import { audit, diff } from '../audit/audit.js';
import { mapLog, mapTrip, num, tripFlags, workMinutes } from '../logs/mappers.js';
import { sendPhoto } from '../photos/photos.js';
import { bumpVehicleOdometer, loadLog, logReading, lowerVehicleOdometer, recheckMismatch, recomputeLog, withPhotos } from '../logs/service.js';
import { XLSX_MAX_ROWS, sendTable } from './export.js';
import { applyLogFilters, applyTripFilters } from './trip-filter.js';

export const reportsRouter = Router();

// ---------------------------------------------------------------- trips

function tripBaseQuery() {
  return db('trips as t')
    .join('daily_logs as l', 'l.id', 't.daily_log_id')
    .join('users as u', 'u.id', 't.driver_id')
    .leftJoin('drivers as d', 'd.user_id', 't.driver_id')
    .join('vehicles as v', 'v.id', 't.vehicle_id')
    .join('clients as c', 'c.id', 't.client_id');
}

const tripColumns = [
  't.*',
  'u.name as driver_name',
  'd.staff_id',
  'v.plate_number',
  'c.name as client_name',
  'l.status as log_status',
  'l.source',
  'l.odometer_mismatch',
];

function mapAdminTrip(r: any): AdminTripRow {
  return {
    ...mapTrip(r),
    logDate: r.log_date,
    driverId: r.driver_id,
    driverName: r.driver_name,
    staffId: r.staff_id,
    vehicleId: r.vehicle_id,
    plateNumber: r.plate_number,
    clientId: r.client_id,
    clientName: r.client_name,
    logStatus: r.log_status,
    source: r.source,
  };
}

// Keyset cursor over (log_date desc, trip_time desc, id desc): stable and fast at any depth.
const encodeCursor = (r: any) => Buffer.from(JSON.stringify([r.log_date, iso(r.trip_time), r.id])).toString('base64url');
function decodeCursor(cursor: string): [string, Date, string] {
  try {
    const [d, t, id] = JSON.parse(Buffer.from(cursor, 'base64url').toString());
    if (typeof d !== 'string' || typeof t !== 'string' || typeof id !== 'string') throw new Error();
    return [d, new Date(t), id];
  } catch {
    throw badRequest('Invalid cursor');
  }
}

reportsRouter.get('/trips', async (req, res) => {
  const filters = parseQuery(tripFilters, req);
  const { cursor, limit } = parseQuery(pageQuery, req);
  const q = withPhotos(applyTripFilters(tripBaseQuery(), filters))
    .select(tripColumns)
    .orderBy([
      { column: 't.log_date', order: 'desc' },
      { column: 't.trip_time', order: 'desc' },
      { column: 't.id', order: 'desc' },
    ])
    .limit(limit + 1);
  if (cursor) {
    const [d, t, id] = decodeCursor(cursor);
    q.whereRaw('(t.log_date, t.trip_time, t.id) < (?, ?, ?)', [d, t, id]);
  }
  const rows = await q;
  const page = rows.slice(0, limit);
  res.json({ items: page.map(mapAdminTrip), nextCursor: rows.length > limit ? encodeCursor(page[page.length - 1]) : null });
});

const timeFmt = new Intl.DateTimeFormat('en-GB', { timeZone: env.APP_TIMEZONE, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
const dateTimeFmt = new Intl.DateTimeFormat('en-GB', {
  timeZone: env.APP_TIMEZONE,
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  hourCycle: 'h23',
});

const hours = (min: number | null | undefined) => (min == null ? null : Math.round((min / 60) * 100) / 100);
const litres = (v: unknown) => (v == null ? null : Math.round(Number(v) * 100) / 100);
const time = (d: Date | null) => (d ? timeFmt.format(d) : null);
const dateTime = (d: Date | null) => (d ? dateTimeFmt.format(d).replace(',', '') : null);
/** Opens the photo for an admin who is logged in. */
const photoLink = (id: string | null) => (id ? `${env.APP_URL.replace(/\/$/, '')}/api/admin/photos/${id}` : null);

const FLAG_TEXT: Record<TripFlag, (r: any) => string> = {
  unrecorded_km: (r) => `${r.gap_km} km not recorded before this trip`,
  reading_went_back: (r) => `reading went back ${-r.gap_km} km`,
  too_fast: () => 'too many km for the time',
  photo_reused: () => 'photo used before',
};

const formatOf = (req: Request) => (req.path.endsWith('.xlsx') ? 'xlsx' : 'csv');

/** Streams the query's rows through a mapper, and stops the query when the download is cancelled. */
async function* streamRows(q: Knex.QueryBuilder, map: (r: any) => (string | number | null)[]) {
  const stream = q.stream();
  try {
    for await (const r of stream as AsyncIterable<any>) yield map(r);
  } finally {
    stream.destroy();
  }
}

async function assertFitsExcel(q: Knex.QueryBuilder) {
  const row: any = await q.count({ n: '*' }).first();
  if (Number(row?.n) > XLSX_MAX_ROWS) throw badRequest('Too many rows for one Excel file. Choose a shorter period, or export as CSV.');
}

/** The filtered trips, exactly as the trip list shows them. */
reportsRouter.get(['/trips/export.csv', '/trips/export.xlsx'], async (req, res) => {
  const filters = parseQuery(tripFilters, req);
  const format = formatOf(req);
  if (format === 'xlsx') await assertFitsExcel(applyTripFilters(tripBaseQuery(), filters));
  const q = applyTripFilters(tripBaseQuery(), filters)
    .select(tripColumns)
    .orderBy([
      { column: 't.log_date', order: 'desc' },
      { column: 't.trip_time', order: 'desc' },
      { column: 't.id', order: 'desc' },
    ]);
  await sendTable(req, res, format, {
    name: `trips_${filters.dateFrom ?? 'all'}_${filters.dateTo ?? 'all'}`,
    columns: [
      'Date', 'Driver', 'Staff ID', 'Vehicle', 'Client', 'Start time', 'End time', 'Hours', 'From', 'To', 'Purpose',
      'Start km', 'End km', 'Distance km', 'Fuel bought (L)', 'Fuel used (L)', 'Tank level',
      'Confirmed at', 'Log status', 'Source', 'Flags', 'Start photo', 'End photo',
    ],
    rows: streamRows(q, (r) => [
      r.log_date, r.driver_name, r.staff_id, r.plate_number, r.client_name,
      time(r.trip_time), time(r.end_time), hours(r.duration_min), r.from_location, r.to_location, r.purpose,
      r.start_km, r.end_km, r.distance_km, litres(r.fuel_bought_l), litres(r.fuel_used_l), TANK_LABELS[r.tank_eighths] ?? r.tank_eighths,
      dateTime(r.confirmed_at), r.log_status, r.source,
      [...tripFlags(r).map((f) => FLAG_TEXT[f](r)), ...(r.odometer_mismatch ? ['odometer mismatch at the start of the day'] : [])].join('; '),
      photoLink(r.start_photo_id), photoLink(r.end_photo_id),
    ]),
  });
});

// ---------------------------------------------------------------- summary

reportsRouter.get('/reports/summary', async (req, res) => {
  const filters = parseQuery(tripFilters, req);
  const { groupBy } = parseQuery(summaryQuery, req);

  const groups = {
    driver: { key: 't.driver_id', label: 'u.name', join: true },
    vehicle: { key: 't.vehicle_id', label: 'v.plate_number', join: true },
    day: { key: 't.log_date', label: 't.log_date', join: false },
    week: { key: "DATE_FORMAT(DATE_SUB(t.log_date, INTERVAL WEEKDAY(t.log_date) DAY), '%Y-%m-%d')", label: null, join: false },
    month: { key: "DATE_FORMAT(t.log_date, '%Y-%m')", label: null, join: false },
  } as const;
  const g = groups[groupBy];

  const q = db('trips as t').join('daily_logs as l', 'l.id', 't.daily_log_id');
  if (groupBy === 'driver') q.join('users as u', 'u.id', 't.driver_id');
  if (groupBy === 'vehicle') q.join('vehicles as v', 'v.id', 't.vehicle_id');
  applyTripFilters(q, filters);
  const keyExpr = g.key;
  const labelExpr = g.label ?? g.key;
  const rows = await q
    .select(
      db.raw(`${keyExpr} as grp_key`),
      db.raw(g.join ? `MIN(${labelExpr}) as grp_label` : `${labelExpr} as grp_label`),
      db.raw('COUNT(*) as trips'),
      db.raw('COUNT(DISTINCT t.daily_log_id) as logs'),
      db.raw('COALESCE(SUM(t.distance_km), 0) as total_km'),
      db.raw('COALESCE(SUM(t.fuel_bought_l), 0) as fuel_bought'),
      db.raw('COALESCE(SUM(t.fuel_used_l), 0) as fuel_used'),
      db.raw('COALESCE(SUM(t.duration_min), 0) as driving_min'),
    )
    .groupByRaw(keyExpr)
    .orderByRaw(groupBy === 'driver' || groupBy === 'vehicle' ? 'grp_label asc' : 'grp_key desc')
    .limit(5000);

  const mapped: SummaryRow[] = rows.map((r: any) => ({
    key: String(r.grp_key),
    label: String(r.grp_label),
    trips: num(r.trips),
    logs: num(r.logs),
    totalKm: num(r.total_km),
    fuelBoughtL: Math.round(num(r.fuel_bought) * 100) / 100,
    fuelUsedL: Math.round(num(r.fuel_used) * 100) / 100,
    drivingMin: num(r.driving_min),
  }));

  const totalsRow: any = await applyTripFilters(db('trips as t').join('daily_logs as l', 'l.id', 't.daily_log_id'), filters)
    .first(
      db.raw('COUNT(*) as trips'),
      db.raw('COUNT(DISTINCT t.daily_log_id) as logs'),
      db.raw('COALESCE(SUM(t.distance_km), 0) as total_km'),
      db.raw('COALESCE(SUM(t.fuel_bought_l), 0) as fuel_bought'),
      db.raw('COALESCE(SUM(t.fuel_used_l), 0) as fuel_used'),
      db.raw('COALESCE(SUM(t.duration_min), 0) as driving_min'),
    );
  const body: SummaryResponse = {
    groupBy,
    rows: mapped,
    totals: {
      trips: num(totalsRow?.trips),
      logs: num(totalsRow?.logs),
      totalKm: num(totalsRow?.total_km),
      fuelBoughtL: Math.round(num(totalsRow?.fuel_bought) * 100) / 100,
      fuelUsedL: Math.round(num(totalsRow?.fuel_used) * 100) / 100,
      drivingMin: num(totalsRow?.driving_min),
    },
  };
  res.json(body);
});

// ---------------------------------------------------------------- daily logs

reportsRouter.get('/logs', async (req, res) => {
  const filters = parseQuery(tripFilters, req);
  const { cursor, limit } = parseQuery(pageQuery, req);
  const q = applyLogFilters(
    db('daily_logs as l')
      .join('users as u', 'u.id', 'l.driver_id')
      .join('vehicles as v', 'v.id', 'l.vehicle_id')
      .select('l.*', 'u.name as driver_name', 'v.plate_number'),
    filters,
  )
    .orderBy([
      { column: 'l.log_date', order: 'desc' },
      { column: 'l.id', order: 'desc' },
    ])
    .limit(limit + 1);
  if (cursor) {
    const [d, id] = (() => {
      try {
        return JSON.parse(Buffer.from(cursor, 'base64url').toString()) as [string, string];
      } catch {
        throw badRequest('Invalid cursor');
      }
    })();
    q.whereRaw('(l.log_date, l.id) < (?, ?)', [d, id]);
  }
  const rows = await q;
  const page = rows.slice(0, limit);
  const last = page[page.length - 1];
  res.json({
    items: page.map((r: any) => mapLog(r)),
    nextCursor: rows.length > limit ? Buffer.from(JSON.stringify([last.log_date, last.id])).toString('base64url') : null,
  });
});

/** The filtered daily logs, one row per driver per day. */
reportsRouter.get(['/logs/export.csv', '/logs/export.xlsx'], async (req, res) => {
  const filters = parseQuery(tripFilters, req);
  const format = formatOf(req);
  if (format === 'xlsx') await assertFitsExcel(applyLogFilters(db('daily_logs as l'), filters));
  const q = applyLogFilters(
    db('daily_logs as l')
      .join('users as u', 'u.id', 'l.driver_id')
      .leftJoin('drivers as d', 'd.user_id', 'l.driver_id')
      .join('vehicles as v', 'v.id', 'l.vehicle_id')
      .join('clients as c', 'c.id', 'l.client_id')
      .select('l.*', 'u.name as driver_name', 'd.staff_id', 'v.plate_number', 'c.name as client_name'),
    filters,
  ).orderBy([
    { column: 'l.log_date', order: 'desc' },
    { column: 'l.id', order: 'desc' },
  ]);
  await sendTable(req, res, format, {
    name: `daily-logs_${filters.dateFrom ?? 'all'}_${filters.dateTo ?? 'all'}`,
    columns: [
      'Date', 'Driver', 'Staff ID', 'Vehicle', 'Client', 'Odometer start', 'Trips', 'Distance km',
      'Work started', 'Work ended', 'Working hours', 'Driving hours', 'Fuel bought (L)', 'Fuel used (L)',
      'Vehicle condition', 'Remarks', 'Status', 'Submitted at', 'Source', 'Flags',
    ],
    rows: streamRows(q, (r) => [
      r.log_date, r.driver_name, r.staff_id, r.plate_number, r.client_name, r.odometer_start, r.trip_count, r.total_km,
      dateTime(r.work_start), dateTime(r.work_end), hours(workMinutes(r)), hours(r.driving_min), litres(r.total_fuel_bought_l), litres(r.total_fuel_used_l),
      r.vehicle_condition, r.remarks, r.status, dateTime(r.submitted_at), r.source,
      [
        r.flagged_trip_count ? `${r.flagged_trip_count} flagged trip${r.flagged_trip_count > 1 ? 's' : ''}` : '',
        r.odometer_mismatch ? 'odometer mismatch at the start of the day' : '',
        r.late_submit ? 'submitted late' : '',
      ].filter(Boolean).join('; '),
    ]),
  });
});

const uuidParam = z.string().uuid();

reportsRouter.get('/photos/:id', (req, res) => sendPhoto(req, res));

reportsRouter.get('/logs/:id', async (req, res) => {
  const log = await loadLog(uuidParam.parse(req.params.id));
  if (!log) throw notFound('Log not found');
  res.json({ log });
});

// ---------------------------------------------------------------- corrections (audited)

reportsRouter.patch('/trips/:id', async (req, res) => {
  const id = uuidParam.parse(req.params.id);
  const body = parseBody(adminTripPatch, req);
  let logId = '';
  await db.transaction(async (trx) => {
    const trip = await trx('trips').where({ id }).forUpdate().first();
    if (!trip) throw notFound('Trip not found');
    logId = trip.daily_log_id;
    const startKm = body.startKm ?? trip.start_km;
    const endKm = body.endKm ?? trip.end_km;
    const tripTime = body.tripTime ? new Date(body.tripTime) : trip.trip_time;
    const endTime = body.endTime ? new Date(body.endTime) : trip.end_time;
    if (endTime && endTime < tripTime) throw badRequest('End time cannot be before the start time', { endTime: 'Before the start time' });
    if (endKm < startKm) throw badRequest('End km cannot be lower than start km', { endKm: 'Lower than start km' });
    const changes = {
      trip_time: body.tripTime ? new Date(body.tripTime) : undefined,
      end_time: body.endTime ? new Date(body.endTime) : undefined,
      from_location: body.fromLocation,
      to_location: body.toLocation,
      purpose: body.purpose,
      start_km: body.startKm,
      end_km: body.endKm,
      fuel_bought_l: body.fuelBoughtL,
      tank_eighths: body.tankEighths,
    };
    const d = diff(
      { ...trip, fuel_bought_l: trip.fuel_bought_l == null ? null : Number(trip.fuel_bought_l) },
      changes as Record<string, unknown>,
    );
    if (!d.changed) return;
    const readingBefore = await logReading(trx, logId);
    await trx('trips').where({ id }).update(Object.fromEntries(Object.entries(changes).filter(([, v]) => v !== undefined)));
    await recomputeLog(trx, logId);
    const log = await trx('daily_logs').where({ id: logId }).first('vehicle_id', 'status');
    if (log.status === 'submitted') {
      await bumpVehicleOdometer(trx, log.vehicle_id, logId);
      await lowerVehicleOdometer(trx, log.vehicle_id, logId, readingBefore);
    }
    await recheckMismatch(trx, log.vehicle_id, logId, false, readingBefore);
    await audit(trx, req, { action: 'trip.corrected', entityType: 'trip', entityId: id, before: d.before, after: { ...d.after, reason: body.reason } });
  });
  res.json({ log: await loadLog(logId) });
});

reportsRouter.patch('/logs/:id', async (req, res) => {
  const id = uuidParam.parse(req.params.id);
  const body = parseBody(adminLogPatch, req);
  await db.transaction(async (trx) => {
    const log = await trx('daily_logs').where({ id }).forUpdate().first();
    if (!log) throw notFound('Log not found');
    const changes: Record<string, unknown> = {
      odometer_start: body.odometerStart,
      start_tank_eighths: body.startTankEighths,
      vehicle_condition: body.vehicleCondition,
      remarks: body.remarks,
      status: body.status,
    };
    const d = diff(log, changes);
    if (!d.changed) return;
    const update = Object.fromEntries(Object.entries(changes).filter(([, v]) => v !== undefined));
    if (body.status === 'submitted' && log.status !== 'submitted') update.submitted_at = new Date();
    if (body.status === 'open') update.submitted_at = null;
    if (body.odometerStart !== undefined) update.odometer_start_auto = false;
    const readingBefore = await logReading(trx, id);
    await trx('daily_logs').where({ id }).update(update);
    await recomputeLog(trx, id);
    if ((body.status ?? log.status) === 'submitted') await bumpVehicleOdometer(trx, log.vehicle_id, id);
    if (log.status === 'submitted') await lowerVehicleOdometer(trx, log.vehicle_id, id, readingBefore);
    await recheckMismatch(trx, log.vehicle_id, id, body.odometerStart !== undefined && body.odometerStart !== log.odometer_start, readingBefore);
    await audit(trx, req, {
      action: body.status === 'open' && log.status === 'submitted' ? 'log.reopened' : 'log.corrected',
      entityType: 'daily_log',
      entityId: id,
      before: d.before,
      after: { ...d.after, reason: body.reason },
    });
  });
  res.json({ log: await loadLog(id) });
});
