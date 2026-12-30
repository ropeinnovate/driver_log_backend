import { randomUUID } from 'node:crypto';
import { MAX_KM, MAX_FUEL_L, UPLOAD_COLUMNS, type RowError, type UploadType } from '@logbook/shared';
import type { Db } from '../../db/knex.js';
import { normalisePhone, normalisePlate } from '../../lib/phone.js';
import { localDateTimeToUtc, todayLocal } from '../../lib/time.js';

export type RawRow = Record<string, string>;

/** A validated row ready to write, plus what will happen to it. */
export interface PlannedRow {
  row: number;
  action: 'create' | 'update' | 'skip';
  data: Record<string, any>;
}

export interface ValidationResult {
  errors: RowError[];
  planned: PlannedRow[];
}

const chunk = <T>(items: T[], size: number) => Array.from({ length: Math.ceil(items.length / size) }, (_, i) => items.slice(i * size, i * size + size));

async function whereInChunked<T = any>(conn: Db, table: string, column: string, values: (string | number)[], columns: string[]): Promise<T[]> {
  const unique = [...new Set(values)];
  const out: T[] = [];
  for (const part of chunk(unique, 500)) out.push(...((await conn(table).whereIn(column, part).select(columns)) as T[]));
  return out;
}

export function checkHeaders(type: UploadType, headers: string[]): string | null {
  const missing = UPLOAD_COLUMNS[type].filter((c) => c.required && !headers.includes(c.name)).map((c) => c.name);
  return missing.length ? `Missing column${missing.length > 1 ? 's' : ''}: ${missing.join(', ')}. Download the template to see the expected columns.` : null;
}

class RowCollector {
  errors: RowError[] = [];
  add(row: number, column: string | undefined, message: string) {
    this.errors.push({ row, column, message });
  }
}

const int = (v: string | undefined) => (v && /^\d+$/.test(v.replace(/,/g, '')) ? Number(v.replace(/,/g, '')) : null);
const dec = (v: string | undefined) => (v && /^\d+(\.\d+)?$/.test(v.replace(/,/g, '')) ? Number(v.replace(/,/g, '')) : null);

async function clientMap(conn: Db) {
  const clients = await conn('clients').select('id', 'name');
  return new Map(clients.map((c: any) => [c.name.trim().toLowerCase(), c.id as number]));
}

// ---------------------------------------------------------------- clients

async function validateClients(conn: Db, rows: RawRow[]): Promise<ValidationResult> {
  const out = new RowCollector();
  const planned: PlannedRow[] = [];
  const existing = await clientMap(conn);
  const seen = new Map<string, number>();
  rows.forEach((r, i) => {
    const row = i + 1;
    const name = (r.name ?? '').trim();
    if (!name) return out.add(row, 'name', 'Required');
    if (name.length > 120) return out.add(row, 'name', 'Too long (max 120)');
    const key = name.toLowerCase();
    if (seen.has(key)) return out.add(row, 'name', `Duplicate of row ${seen.get(key)}`);
    seen.set(key, row);
    planned.push({ row, action: existing.has(key) ? 'skip' : 'create', data: { name } });
  });
  return { errors: out.errors, planned };
}

// ---------------------------------------------------------------- vehicles

async function validateVehicles(conn: Db, rows: RawRow[]): Promise<ValidationResult> {
  const out = new RowCollector();
  const planned: PlannedRow[] = [];
  const clients = await clientMap(conn);
  const plates = rows.map((r) => normalisePlate(r.plate_number ?? '')).filter(Boolean);
  const existing = new Map((await whereInChunked<any>(conn, 'vehicles', 'plate_number', plates, ['id', 'plate_number', 'client_id'])).map((v) => [v.plate_number, v]));
  const assigned = new Set(
    (await whereInChunked<any>(conn, 'drivers', 'vehicle_id', [...existing.values()].map((v) => v.id), ['vehicle_id', 'active'])).filter((d) => d.active).map((d) => d.vehicle_id),
  );
  const seen = new Map<string, number>();

  rows.forEach((r, i) => {
    const row = i + 1;
    const before = out.errors.length;
    const plate = normalisePlate(r.plate_number ?? '');
    if (!plate) out.add(row, 'plate_number', 'Required');
    else if (plate.length > 20) out.add(row, 'plate_number', 'Too long (max 20)');
    else if (seen.has(plate)) out.add(row, 'plate_number', `Duplicate of row ${seen.get(plate)}`);
    else seen.set(plate, row);

    const clientId = clients.get((r.client ?? '').trim().toLowerCase());
    if (!(r.client ?? '').trim()) out.add(row, 'client', 'Required');
    else if (!clientId) out.add(row, 'client', `Unknown client "${r.client}". Upload clients first.`);

    const capacity = dec(r.tank_capacity_l);
    if (!r.tank_capacity_l) out.add(row, 'tank_capacity_l', 'Required');
    else if (capacity == null || capacity <= 0 || capacity > MAX_FUEL_L) out.add(row, 'tank_capacity_l', 'Enter litres, e.g. 60');

    const odometer = r.odometer_km ? int(r.odometer_km) : null;
    if (r.odometer_km && (odometer == null || odometer > MAX_KM)) out.add(row, 'odometer_km', 'Enter whole kilometres');

    const current = plate ? existing.get(plate) : undefined;
    if (current && clientId && current.client_id !== clientId && assigned.has(current.id))
      out.add(row, 'client', 'This vehicle has a driver; unassign them before moving it to another client');

    if (out.errors.length === before)
      planned.push({
        row,
        action: current ? 'update' : 'create',
        data: { id: current?.id, plate_number: plate, client_id: clientId, tank_capacity_l: capacity, ...(odometer != null ? { last_odometer_km: odometer, preset_odometer_km: odometer } : {}) },
      });
  });
  return { errors: out.errors, planned };
}

// ---------------------------------------------------------------- drivers

async function validateDrivers(conn: Db, rows: RawRow[]): Promise<ValidationResult> {
  const out = new RowCollector();
  const planned: PlannedRow[] = [];
  const clients = await clientMap(conn);
  const phones = rows.map((r) => normalisePhone(r.phone ?? '')).filter((p): p is string => !!p);
  const users = new Map((await whereInChunked<any>(conn, 'users', 'phone', phones, ['id', 'phone', 'role', 'name'])).map((u) => [u.phone, u]));
  const plates = rows.map((r) => normalisePlate(r.plate_number ?? '')).filter(Boolean);
  const vehicles = new Map((await whereInChunked<any>(conn, 'vehicles', 'plate_number', plates, ['id', 'plate_number', 'client_id', 'active'])).map((v) => [v.plate_number, v]));
  // Current active holder of each vehicle
  const holders = new Map<number, { user_id: number; name: string }>();
  for (const part of chunk([...vehicles.values()].map((v) => v.id), 500)) {
    const rowsH = await conn('drivers as d').join('users as u', 'u.id', 'd.user_id').whereIn('d.vehicle_id', part).where('d.active', true).select('d.vehicle_id', 'd.user_id', 'u.name');
    for (const h of rowsH) holders.set(h.vehicle_id, { user_id: h.user_id, name: h.name });
  }
  const staffIds = rows.map((r) => (r.staff_id ?? '').trim()).filter(Boolean);
  const staffOwners = new Map((await whereInChunked<any>(conn, 'drivers', 'staff_id', staffIds, ['staff_id', 'user_id'])).map((d) => [d.staff_id, d.user_id]));

  // Vehicle each existing driver is given in this file (lets two drivers swap vehicles in one upload)
  const fileVehicleOf = new Map<number, string>();
  for (const r of rows) {
    const u = users.get(normalisePhone(r.phone ?? '') ?? '');
    if (u) fileVehicleOf.set(u.id, normalisePlate(r.plate_number ?? ''));
  }

  const seenPhone = new Map<string, number>();
  const seenPlate = new Map<string, number>();
  const seenStaff = new Map<string, number>();

  rows.forEach((r, i) => {
    const row = i + 1;
    const before = out.errors.length;
    const name = (r.name ?? '').trim();
    if (!name) out.add(row, 'name', 'Required');
    else if (name.length > 120) out.add(row, 'name', 'Too long (max 120)');

    const phone = normalisePhone(r.phone ?? '');
    if (!(r.phone ?? '').trim()) out.add(row, 'phone', 'Required');
    else if (!phone) out.add(row, 'phone', `"${r.phone}" is not a valid phone number`);
    else if (seenPhone.has(phone)) out.add(row, 'phone', `Duplicate of row ${seenPhone.get(phone)}`);
    else seenPhone.set(phone, row);
    const existingUser = phone ? users.get(phone) : undefined;
    if (existingUser && existingUser.role !== 'driver') out.add(row, 'phone', `${phone} belongs to an admin account`);

    const email = (r.email ?? '').trim();
    if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) out.add(row, 'email', 'Not a valid email');

    const staffId = (r.staff_id ?? '').trim() || null;
    if (staffId) {
      if (staffId.length > 40) out.add(row, 'staff_id', 'Too long (max 40)');
      else if (seenStaff.has(staffId)) out.add(row, 'staff_id', `Duplicate of row ${seenStaff.get(staffId)}`);
      else {
        seenStaff.set(staffId, row);
        const owner = staffOwners.get(staffId);
        if (owner && owner !== existingUser?.id) out.add(row, 'staff_id', 'Already used by another driver');
      }
    }

    const clientId = clients.get((r.client ?? '').trim().toLowerCase());
    if (!(r.client ?? '').trim()) out.add(row, 'client', 'Required');
    else if (!clientId) out.add(row, 'client', `Unknown client "${r.client}". Upload clients first.`);

    const plate = normalisePlate(r.plate_number ?? '');
    const vehicle = plate ? vehicles.get(plate) : undefined;
    if (!plate) out.add(row, 'plate_number', 'Required');
    else if (!vehicle) out.add(row, 'plate_number', `Unknown vehicle ${plate}. Upload vehicles first.`);
    else if (!vehicle.active) out.add(row, 'plate_number', `${plate} is deactivated`);
    else if (clientId && vehicle.client_id !== clientId) out.add(row, 'plate_number', `${plate} belongs to a different client`);
    else if (seenPlate.has(plate)) out.add(row, 'plate_number', `${plate} is also assigned in row ${seenPlate.get(plate)}; one vehicle per driver`);
    else {
      seenPlate.set(plate, row);
      const holder = holders.get(vehicle.id);
      // Allowed if the holder is this same driver, or the holder gets a different vehicle in this same file.
      const holderMoving = holder ? (fileVehicleOf.has(holder.user_id) && fileVehicleOf.get(holder.user_id) !== plate) : false;
      if (holder && holder.user_id !== existingUser?.id && !holderMoving) out.add(row, 'plate_number', `${plate} is already assigned to ${holder.name}`);
    }

    if (out.errors.length === before)
      planned.push({
        row,
        action: existingUser ? 'update' : 'create',
        data: { userId: existingUser?.id, name, phone, email: email || null, staff_id: staffId, client_id: clientId, vehicle_id: vehicle!.id },
      });
  });
  return { errors: out.errors, planned };
}

// ---------------------------------------------------------------- paper trips

async function validatePaperTrips(conn: Db, rows: RawRow[]): Promise<ValidationResult> {
  const out = new RowCollector();
  const planned: PlannedRow[] = [];
  const today = todayLocal();
  const phones = rows.map((r) => normalisePhone(r.driver_phone ?? '')).filter((p): p is string => !!p);
  const drivers = new Map(
    (
      await (async () => {
        const res: any[] = [];
        for (const part of chunk([...new Set(phones)], 500))
          res.push(...(await conn('users as u').join('drivers as d', 'd.user_id', 'u.id').whereIn('u.phone', part).select('u.id', 'u.phone', 'd.client_id')));
        return res;
      })()
    ).map((d) => [d.phone, d]),
  );
  const plates = rows.map((r) => normalisePlate(r.plate_number ?? '')).filter(Boolean);
  const vehicles = new Map((await whereInChunked<any>(conn, 'vehicles', 'plate_number', plates, ['id', 'plate_number', 'client_id', 'tank_capacity_l'])).map((v) => [v.plate_number, v]));

  // Group rows into daily logs by driver + date
  const groups = new Map<string, { rows: number[]; header: any; trips: any[] }>();
  rows.forEach((r, i) => {
    const row = i + 1;
    const before = out.errors.length;
    const phone = normalisePhone(r.driver_phone ?? '');
    const driver = phone ? drivers.get(phone) : undefined;
    if (!phone) out.add(row, 'driver_phone', 'Not a valid phone number');
    else if (!driver) out.add(row, 'driver_phone', `No driver with phone ${phone}`);

    const date = (r.date ?? '').trim();
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || Number.isNaN(Date.parse(date))) out.add(row, 'date', 'Use YYYY-MM-DD');
    else if (date > today) out.add(row, 'date', 'Cannot be in the future');

    const plate = normalisePlate(r.plate_number ?? '');
    const vehicle = plate ? vehicles.get(plate) : undefined;
    if (!vehicle) out.add(row, 'plate_number', `Unknown vehicle ${plate || '(blank)'}`);

    const odometerStart = int(r.odometer_start);
    if (odometerStart == null) out.add(row, 'odometer_start', 'Enter whole kilometres');
    const startTank = int(r.start_tank_eighths);
    if (startTank == null || startTank > 8) out.add(row, 'start_tank_eighths', '0 (empty) to 8 (full)');
    const time = (r.time ?? '').trim();
    if (!/^([01]?\d|2[0-3]):[0-5]\d$/.test(time)) out.add(row, 'time', 'Use HH:MM (24-hour)');
    const endTime = (r.end_time ?? '').trim();
    if (endTime && !/^([01]?\d|2[0-3]):[0-5]\d$/.test(endTime)) out.add(row, 'end_time', 'Use HH:MM (24-hour)');
    else if (endTime && endTime.padStart(5, '0') < time.padStart(5, '0')) out.add(row, 'end_time', 'Earlier than the start time');
    for (const col of ['from', 'to', 'purpose'] as const) {
      const v = (r[col] ?? '').trim();
      if (!v) out.add(row, col, 'Required');
      else if (v.length > (col === 'purpose' ? 255 : 150)) out.add(row, col, 'Too long');
    }
    const startKm = int(r.start_km);
    const endKm = int(r.end_km);
    if (startKm == null) out.add(row, 'start_km', 'Enter whole kilometres');
    if (endKm == null) out.add(row, 'end_km', 'Enter whole kilometres');
    if (startKm != null && endKm != null && endKm < startKm) out.add(row, 'end_km', 'Lower than start km');
    const fuel = r.fuel_bought_l ? dec(r.fuel_bought_l) : null;
    if (r.fuel_bought_l && (fuel == null || fuel > MAX_FUEL_L)) out.add(row, 'fuel_bought_l', 'Enter litres');
    const tank = int(r.tank_eighths);
    if (tank == null || tank > 8) out.add(row, 'tank_eighths', '0 (empty) to 8 (full)');
    if (out.errors.length !== before) return;

    const key = `${driver.id}|${date}`;
    const header = {
      driver_id: driver.id,
      client_id: vehicle.client_id,
      vehicle_id: vehicle.id,
      log_date: date,
      odometer_start: odometerStart,
      start_tank_eighths: startTank,
      tank_capacity_l: Number(vehicle.tank_capacity_l),
      vehicle_condition: (r.vehicle_condition ?? '').trim() || null,
      remarks: (r.remarks ?? '').trim() || null,
    };
    const g = groups.get(key);
    if (g) {
      if (g.header.vehicle_id !== header.vehicle_id || g.header.odometer_start !== header.odometer_start || g.header.start_tank_eighths !== header.start_tank_eighths)
        return out.add(row, 'plate_number', `Plate, odometer start and start tank must match row ${g.rows[0]} (same driver and date)`);
      g.header.vehicle_condition ??= header.vehicle_condition;
      g.header.remarks ??= header.remarks;
    }
    const target = g ?? { rows: [], header, trips: [] };
    target.rows.push(row);
    target.trips.push({
      row,
      trip_time: localDateTimeToUtc(date, time.padStart(5, '0')),
      end_time: endTime ? localDateTimeToUtc(date, endTime.padStart(5, '0')) : null,
      from_location: r.from.trim(),
      to_location: r.to.trim(),
      purpose: r.purpose.trim(),
      start_km: startKm,
      end_km: endKm,
      fuel_bought_l: fuel || null,
      tank_eighths: tank,
    });
    if (!g) groups.set(key, target);
  });

  // A paper log may not overwrite a log already in the system for that driver and date.
  for (const g of groups.values()) {
    const existing = await conn('daily_logs').where({ driver_id: g.header.driver_id, log_date: g.header.log_date }).first('id', 'source');
    if (existing) {
      out.add(g.rows[0], 'date', `A log already exists for this driver on ${g.header.log_date}${existing.source === 'paper' ? ' (uploaded earlier)' : ''}`);
      continue;
    }
    planned.push({ row: g.rows[0], action: 'create', data: { id: randomUUID(), header: g.header, trips: g.trips } });
  }
  return { errors: out.errors, planned };
}

export function validateRows(type: UploadType, conn: Db, rows: RawRow[]): Promise<ValidationResult> {
  switch (type) {
    case 'clients':
      return validateClients(conn, rows);
    case 'vehicles':
      return validateVehicles(conn, rows);
    case 'drivers':
      return validateDrivers(conn, rows);
    case 'paper-trips':
      return validatePaperTrips(conn, rows);
  }
}
