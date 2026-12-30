import type { Knex } from 'knex';
import { Router, type Request, type Response } from 'express';
import { z } from 'zod';
import {
  adminInput,
  assignVehicleRequest,
  clientInput,
  driverInput,
  isAdminRole,
  resetPasswordQuery,
  vehicleInput,
  type AuditNames,
  type AuditRow,
  type ClientRow,
  type ResetPasswordResponse,
  type Role,
  type UserRow,
  type VehicleRow,
} from '@logbook/shared';
import { db, type Db } from '../../db/knex.js';
import { badRequest, conflict, forbidden, notFound } from '../../lib/errors.js';
import { normalisePhone, normalisePlate } from '../../lib/phone.js';
import { iso } from '../../lib/time.js';
import { requireRole } from '../../middleware/auth.js';
import { parseBody, parseQuery } from '../../middleware/validate.js';
import { audit, diff } from '../audit/audit.js';
import { issueOneTimePassword } from '../auth/otp.js';
import { deliverOtp } from '../notifications/otp-delivery.js';
import { assertVehicleAssignable } from './assignment.js';

export const adminRouter = Router();

const idParam = z.coerce.number().int().positive();
const listQuery = z.object({
  q: z.string().trim().max(100).optional(),
  clientId: z.coerce.number().int().positive().optional(),
  active: z.enum(['true', 'false', 'all']).default('true'),
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(2000).default(50),
});
const like = (s: string) => `%${s.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;

/** Matches a plate typed with or without its hyphens: "lnd101" finds LND-101-AA. */
const orPlateLike = (w: Knex.QueryBuilder, q: string) => {
  const plate = normalisePlate(q).replaceAll('-', '');
  if (plate) w.orWhereRaw("REPLACE(v.plate_number, '-', '') LIKE ?", [like(plate)]);
};

function requirePhone(input: string) {
  const phone = normalisePhone(input);
  if (!phone) throw badRequest('Enter a valid phone number', { phone: 'Invalid phone number' });
  return phone;
}

async function assertPhoneFree(conn: Db, phone: string, exceptUserId?: number) {
  const q = conn('users').where({ phone });
  if (exceptUserId) q.whereNot({ id: exceptUserId });
  const other = await q.first('name');
  if (other) throw conflict(`${phone} is already used by ${other.name}`, { phone: `Used by ${other.name}` });
}

/** Issues an OTP and sends it. With reveal, the plain OTP is returned once (fallback when SMS/email fail). */
async function resetAndDeliver(req: Request, userId: number, reveal: boolean, action: string): Promise<ResetPasswordResponse> {
  const user = await db('users').where({ id: userId }).first('id', 'name', 'phone', 'email');
  const { otp, expiresAt } = await db.transaction(async (trx) => {
    const issued = await issueOneTimePassword(trx, userId);
    await audit(trx, req, { action, entityType: 'user', entityId: userId, after: { revealed: reveal } });
    return issued;
  });
  const delivered = await deliverOtp(user, otp, expiresAt);
  return { delivered, expiresAt: expiresAt.toISOString(), ...(reveal ? { oneTimePassword: otp } : {}) };
}

// ---------------------------------------------------------------- clients

adminRouter.get('/clients', async (_req, res) => {
  const rows = await db('clients as c')
    .select(
      'c.id',
      'c.name',
      db.raw('(SELECT COUNT(*) FROM drivers d WHERE d.client_id = c.id AND d.active = 1) as driver_count'),
      db.raw('(SELECT COUNT(*) FROM vehicles v WHERE v.client_id = c.id AND v.active = 1) as vehicle_count'),
    )
    .orderBy('c.name');
  const items: ClientRow[] = rows.map((r: any) => ({ id: r.id, name: r.name, driverCount: Number(r.driver_count), vehicleCount: Number(r.vehicle_count) }));
  res.json({ items });
});

adminRouter.post('/clients', async (req, res) => {
  const body = parseBody(clientInput, req);
  const exists = await db('clients').where({ name: body.name }).first('id');
  if (exists) throw conflict('A client with that name already exists', { name: 'Already exists' });
  const id = await db.transaction(async (trx) => {
    const [id] = await trx('clients').insert({ name: body.name });
    await audit(trx, req, { action: 'client.created', entityType: 'client', entityId: id, after: body });
    return id;
  });
  res.status(201).json({ id });
});

adminRouter.patch('/clients/:id', async (req, res) => {
  const id = idParam.parse(req.params.id);
  const body = parseBody(clientInput, req);
  await db.transaction(async (trx) => {
    const before = await trx('clients').where({ id }).first();
    if (!before) throw notFound('Client not found');
    const clash = await trx('clients').where({ name: body.name }).whereNot({ id }).first('id');
    if (clash) throw conflict('A client with that name already exists', { name: 'Already exists' });
    await trx('clients').where({ id }).update({ name: body.name });
    await audit(trx, req, { action: 'client.updated', entityType: 'client', entityId: id, before: { name: before.name }, after: body });
  });
  res.json({ ok: true });
});

/**
 * For a client made by mistake or no longer needed. Its deactivated drivers and vehicles go with it.
 * Refused while any of them is active, and always when there are daily logs: those records are kept.
 */
adminRouter.delete('/clients/:id', async (req, res) => {
  const id = idParam.parse(req.params.id);
  await db.transaction(async (trx) => {
    const client = await trx('clients').where({ id }).forUpdate().first();
    if (!client) throw notFound('Client not found');
    const drivers = await trx('drivers as d').join('users as u', 'u.id', 'd.user_id').where('d.client_id', id).forUpdate().select('u.id', 'u.name', 'd.active');
    const vehicles = await trx('vehicles').where({ client_id: id }).forUpdate().select('id', 'plate_number as name', 'active');
    const driverIds = drivers.map((d) => d.id);
    const vehicleIds = vehicles.map((v) => v.id);
    const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`;

    // Also logs made under another client, by a driver or vehicle that has since moved to this one
    const logs = Number((await trx('daily_logs').where({ client_id: id }).orWhereIn('driver_id', driverIds).orWhereIn('vehicle_id', vehicleIds).count({ n: '*' }).first())!.n);
    if (logs) throw conflict(`${client.name} cannot be deleted: it has ${plural(logs, 'daily log')}, and trip records are kept.`);
    const active = [[drivers.filter((d) => d.active).length, 'active driver'], [vehicles.filter((v) => v.active).length, 'active vehicle']] as const;
    if (active.some(([n]) => n)) {
      const list = active.filter(([n]) => n).map(([n, word]) => plural(n, word)).join(' and ');
      throw conflict(`${client.name} cannot be deleted: it still has ${list}. Deactivate them first.`);
    }

    await trx('odometer_photos').whereIn('driver_id', driverIds).delete();
    await trx('users').whereIn('id', driverIds).delete(); // their driver profile, sessions and messages go with them
    await trx('vehicles').whereIn('id', vehicleIds).delete();
    await trx('clients').where({ id }).delete();
    // The names are kept here, so earlier entries about them can still be read
    const names = (list: { id: number; name: string }[]) => list.map(({ id, name }) => ({ id, name }));
    await audit(trx, req, { action: 'client.deleted', entityType: 'client', entityId: id, before: { name: client.name, drivers: names(drivers), vehicles: names(vehicles) } });
  });
  res.json({ ok: true });
});

// ---------------------------------------------------------------- vehicles

function mapVehicle(r: any): VehicleRow {
  return {
    id: r.id,
    plateNumber: r.plate_number,
    clientId: r.client_id,
    clientName: r.client_name,
    tankCapacityL: Number(r.tank_capacity_l),
    lastOdometerKm: r.last_odometer_km,
    presetOdometerKm: r.preset_odometer_km,
    active: !!r.active,
    driverId: r.driver_id ?? null,
    driverName: r.driver_name ?? null,
  };
}

const vehicleSelect = () =>
  db('vehicles as v')
    .join('clients as c', 'c.id', 'v.client_id')
    .leftJoin('drivers as d', function () {
      this.on('d.vehicle_id', 'v.id').andOn('d.active', db.raw('1'));
    })
    .leftJoin('users as u', 'u.id', 'd.user_id')
    .select('v.*', 'c.name as client_name', 'd.user_id as driver_id', 'u.name as driver_name');

adminRouter.get('/vehicles', async (req, res) => {
  const f = parseQuery(listQuery.extend({ unassigned: z.enum(['true', 'false']).optional() }), req);
  const q = vehicleSelect();
  if (f.q) q.where((w) => orPlateLike(w.whereRaw('u.name LIKE ?', [like(f.q!)]), f.q!));
  if (f.clientId) q.where('v.client_id', f.clientId);
  if (f.active !== 'all') q.where('v.active', f.active === 'true');
  if (f.unassigned === 'true') q.whereNull('d.user_id');
  const [{ total }] = await q.clone().clearSelect().clearOrder().count({ total: '*' });
  const rows = await q.orderBy('v.plate_number').limit(f.pageSize).offset((f.page - 1) * f.pageSize);
  res.json({ items: rows.map(mapVehicle), total: Number(total), page: f.page, pageSize: f.pageSize });
});

adminRouter.post('/vehicles', async (req, res) => {
  const body = parseBody(vehicleInput, req);
  const plate = normalisePlate(body.plateNumber);
  if (!plate) throw badRequest('Enter a plate number', { plateNumber: 'Required' });
  const id = await db.transaction(async (trx) => {
    if (await trx('vehicles').where({ plate_number: plate }).first('id')) throw conflict(`${plate} already exists`, { plateNumber: 'Already exists' });
    if (!(await trx('clients').where({ id: body.clientId }).first('id'))) throw badRequest('Client not found', { clientId: 'Not found' });
    const row = { plate_number: plate, client_id: body.clientId, tank_capacity_l: body.tankCapacityL, last_odometer_km: body.lastOdometerKm ?? null, preset_odometer_km: body.lastOdometerKm ?? null };
    const [id] = await trx('vehicles').insert(row);
    await audit(trx, req, { action: 'vehicle.created', entityType: 'vehicle', entityId: id, after: row });
    return id;
  });
  res.status(201).json({ vehicle: mapVehicle(await vehicleSelect().where('v.id', id).first()) });
});

adminRouter.patch('/vehicles/:id', async (req, res) => {
  const id = idParam.parse(req.params.id);
  const body = parseBody(vehicleInput.partial(), req);
  await db.transaction(async (trx) => {
    const before = await trx('vehicles').where({ id }).forUpdate().first();
    if (!before) throw notFound('Vehicle not found');
    const changes: Record<string, unknown> = {
      plate_number: body.plateNumber ? normalisePlate(body.plateNumber) : undefined,
      client_id: body.clientId,
      tank_capacity_l: body.tankCapacityL,
      last_odometer_km: body.lastOdometerKm ?? undefined,
    };
    // The form always sends the reading; only a new value counts as the admin setting it
    if (body.lastOdometerKm != null && body.lastOdometerKm !== before.last_odometer_km) changes.preset_odometer_km = body.lastOdometerKm;
    if (changes.plate_number && (await trx('vehicles').where({ plate_number: changes.plate_number }).whereNot({ id }).first('id')))
      throw conflict(`${changes.plate_number} already exists`, { plateNumber: 'Already exists' });
    if (body.clientId && body.clientId !== before.client_id) {
      const holder = await trx('drivers').where({ vehicle_id: id, active: true }).first('user_id');
      if (holder) throw conflict('Unassign the driver before moving this vehicle to another client');
    }
    const d = diff({ ...before, tank_capacity_l: Number(before.tank_capacity_l) }, changes);
    if (!d.changed) return;
    await trx('vehicles').where({ id }).update(Object.fromEntries(Object.entries(changes).filter(([, v]) => v !== undefined)));
    await audit(trx, req, { action: 'vehicle.updated', entityType: 'vehicle', entityId: id, ...d });
  });
  res.json({ vehicle: mapVehicle(await vehicleSelect().where('v.id', id).first()) });
});

const setVehicleActive = (activate: boolean) => async (req: Request, res: Response) => {
  const id = idParam.parse(req.params.id);
  await db.transaction(async (trx) => {
    const v = await trx('vehicles').where({ id }).forUpdate().first();
    if (!v) throw notFound('Vehicle not found');
    if (!!v.active === activate) return;
    let unassigned: number | null = null;
    if (!activate) {
      const holder = await trx('drivers').where({ vehicle_id: id, active: true }).first('user_id');
      if (holder) {
        await trx('drivers').where({ user_id: holder.user_id }).update({ vehicle_id: null });
        unassigned = holder.user_id;
      }
    }
    await trx('vehicles').where({ id }).update({ active: activate });
    await audit(trx, req, { action: activate ? 'vehicle.activated' : 'vehicle.deactivated', entityType: 'vehicle', entityId: id, after: { unassignedDriverId: unassigned } });
  });
  res.json({ vehicle: mapVehicle(await vehicleSelect().where('v.id', id).first()) });
};
adminRouter.post('/vehicles/:id/deactivate', setVehicleActive(false));
adminRouter.post('/vehicles/:id/activate', setVehicleActive(true));

// ---------------------------------------------------------------- users (drivers and admins)

function mapUser(r: any): UserRow {
  return {
    id: r.id,
    name: r.name,
    phone: r.phone,
    email: r.email,
    role: r.role,
    active: !!r.active,
    mustChangePassword: !!r.must_change_password,
    lockedUntil: r.locked_until && new Date(r.locked_until) > new Date() ? iso(r.locked_until) : null,
    lastLoginAt: iso(r.last_login_at),
    staffId: r.staff_id ?? null,
    clientId: r.client_id ?? null,
    clientName: r.client_name ?? null,
    vehicleId: r.vehicle_id ?? null,
    plateNumber: r.plate_number ?? null,
  };
}

const userSelect = () =>
  db('users as u')
    .leftJoin('drivers as d', 'd.user_id', 'u.id')
    .leftJoin('clients as c', 'c.id', 'd.client_id')
    .leftJoin('vehicles as v', 'v.id', 'd.vehicle_id')
    .select('u.*', 'd.staff_id', 'd.client_id', 'c.name as client_name', 'd.vehicle_id', 'v.plate_number');

async function listUsers(req: Request, role?: 'driver' | 'admin') {
  const f = parseQuery(listQuery.extend({ role: z.enum(['driver', 'admin']).optional() }), req);
  const q = userSelect();
  const r = role ?? f.role;
  // "admin" means everyone who uses the admin dashboard
  if (r === 'admin') q.whereIn('u.role', ['admin', 'super_admin']);
  else if (r) q.where('u.role', r);
  if (f.q) {
    const digits = f.q.replace(/\D/g, '');
    q.where((w) => {
      w.whereRaw('u.name LIKE ?', [like(f.q!)]).orWhereRaw('d.staff_id LIKE ?', [like(f.q!)]);
      orPlateLike(w, f.q!);
      if (digits.length >= 4) w.orWhereRaw('u.phone LIKE ?', [like(digits.replace(/^0/, ''))]);
    });
  }
  if (f.clientId) q.where('d.client_id', f.clientId);
  if (f.active !== 'all') q.where('u.active', f.active === 'true');
  const [{ total }] = await q.clone().clearSelect().clearOrder().count({ total: '*' });
  const rows = await q.orderBy('u.name').limit(f.pageSize).offset((f.page - 1) * f.pageSize);
  return { items: rows.map(mapUser), total: Number(total), page: f.page, pageSize: f.pageSize };
}

adminRouter.get('/users', async (req, res) => res.json(await listUsers(req)));
adminRouter.get('/drivers', async (req, res) => res.json(await listUsers(req, 'driver')));
adminRouter.get('/admins', async (req, res) => res.json(await listUsers(req, 'admin')));

adminRouter.post('/drivers', async (req, res) => {
  const body = parseBody(driverInput, req);
  const { reveal } = parseQuery(resetPasswordQuery, req);
  const phone = requirePhone(body.phone);
  const userId = await db.transaction(async (trx) => {
    await assertPhoneFree(trx, phone);
    if (!(await trx('clients').where({ id: body.clientId }).first('id'))) throw badRequest('Client not found', { clientId: 'Not found' });
    if (body.staffId && (await trx('drivers').where({ staff_id: body.staffId }).first('user_id')))
      throw conflict('Staff ID already in use', { staffId: 'Already in use' });
    if (body.vehicleId) await assertVehicleAssignable(trx, body.vehicleId, body.clientId);
    const [userId] = await trx('users').insert({ name: body.name, phone, email: body.email ?? null, role: 'driver', must_change_password: true });
    await trx('drivers').insert({ user_id: userId, staff_id: body.staffId, client_id: body.clientId, vehicle_id: body.vehicleId ?? null });
    await audit(trx, req, { action: 'driver.created', entityType: 'user', entityId: userId, after: { ...body, phone } });
    return userId;
  });
  const otp = await resetAndDeliver(req, userId, reveal === '1', 'user.otp_issued');
  res.status(201).json({ user: mapUser(await userSelect().where('u.id', userId).first()), otp });
});

adminRouter.post('/admins', requireRole('super_admin'), async (req, res) => {
  const body = parseBody(adminInput, req);
  const { reveal } = parseQuery(resetPasswordQuery, req);
  const phone = requirePhone(body.phone);
  const userId = await db.transaction(async (trx) => {
    await assertPhoneFree(trx, phone);
    const role = body.superAdmin ? 'super_admin' : 'admin';
    const [userId] = await trx('users').insert({ name: body.name, phone, email: body.email ?? null, role, must_change_password: true });
    await audit(trx, req, { action: 'admin.created', entityType: 'user', entityId: userId, after: { name: body.name, email: body.email, phone, role } });
    return userId;
  });
  const otp = await resetAndDeliver(req, userId, reveal === '1', 'user.otp_issued');
  res.status(201).json({ user: mapUser(await userSelect().where('u.id', userId).first()), otp });
});

adminRouter.patch('/drivers/:id', async (req, res) => {
  const id = idParam.parse(req.params.id);
  const body = parseBody(driverInput.partial(), req);
  await db.transaction(async (trx) => {
    const before = await trx('users as u').join('drivers as d', 'd.user_id', 'u.id').where('u.id', id).forUpdate().first('u.*', 'd.staff_id', 'd.client_id', 'd.vehicle_id', 'd.active as driver_active');
    if (!before) throw notFound('Driver not found');
    const phone = body.phone ? requirePhone(body.phone) : undefined;
    if (phone) await assertPhoneFree(trx, phone, id);
    if (body.staffId && (await trx('drivers').where({ staff_id: body.staffId }).whereNot({ user_id: id }).first('user_id')))
      throw conflict('Staff ID already in use', { staffId: 'Already in use' });
    const clientId = body.clientId ?? before.client_id;
    const vehicleId = body.vehicleId === undefined ? before.vehicle_id : body.vehicleId;
    if (vehicleId && (vehicleId !== before.vehicle_id || clientId !== before.client_id) && before.driver_active)
      await assertVehicleAssignable(trx, vehicleId, clientId, id);
    const userChanges = { name: body.name, phone, email: body.email };
    const driverChanges = { staff_id: body.staffId, client_id: body.clientId, vehicle_id: body.vehicleId };
    const d = diff(before, { ...userChanges, ...driverChanges });
    if (!d.changed) return;
    const clean = (o: Record<string, unknown>) => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined));
    if (Object.keys(clean(userChanges)).length) await trx('users').where({ id }).update(clean(userChanges));
    if (Object.keys(clean(driverChanges)).length) await trx('drivers').where({ user_id: id }).update(clean(driverChanges));
    await audit(trx, req, { action: 'driver.updated', entityType: 'user', entityId: id, ...d });
  });
  res.json({ user: mapUser(await userSelect().where('u.id', id).first()) });
});

adminRouter.put('/drivers/:id/vehicle', async (req, res) => {
  const id = idParam.parse(req.params.id);
  const { vehicleId } = parseBody(assignVehicleRequest, req);
  await db.transaction(async (trx) => {
    const driver = await trx('drivers').where({ user_id: id }).forUpdate().first();
    if (!driver) throw notFound('Driver not found');
    if (driver.vehicle_id === vehicleId) return;
    if (vehicleId) await assertVehicleAssignable(trx, vehicleId, driver.client_id, id);
    await trx('drivers').where({ user_id: id }).update({ vehicle_id: vehicleId });
    await audit(trx, req, { action: 'driver.vehicle_assigned', entityType: 'user', entityId: id, before: { vehicle_id: driver.vehicle_id }, after: { vehicle_id: vehicleId } });
  });
  res.json({ user: mapUser(await userSelect().where('u.id', id).first()) });
});

/** Only a super admin can lock, unlock or reset an admin account; any admin can do so for drivers. */
function assertMayManage(req: Request, targetRole: Role) {
  if (isAdminRole(targetRole) && req.auth!.role !== 'super_admin') throw forbidden('Only a super admin can manage admin accounts');
}

/** Deactivating keeps all past logs; it blocks login and frees the vehicle for another driver. */
const setUserActive = (activate: boolean) => async (req: Request, res: Response) => {
  const id = idParam.parse(req.params.id);
  if (id === req.auth!.userId) throw badRequest('You cannot deactivate your own account');
  await db.transaction(async (trx) => {
    const user = await trx('users').where({ id }).forUpdate().first();
    if (!user) throw notFound('User not found');
    assertMayManage(req, user.role);
    if (!!user.active === activate) return;
    const driver = await trx('drivers').where({ user_id: id }).first();
    if (driver && activate && driver.vehicle_id) await assertVehicleAssignable(trx, driver.vehicle_id, driver.client_id, id);
    await trx('users').where({ id }).update({ active: activate });
    if (driver) await trx('drivers').where({ user_id: id }).update({ active: activate });
    if (!activate) await trx('sessions').where({ user_id: id }).delete();
    await audit(trx, req, { action: activate ? 'user.activated' : 'user.deactivated', entityType: 'user', entityId: id });
  });
  res.json({ user: mapUser(await userSelect().where('u.id', id).first()) });
};
adminRouter.post('/users/:id/deactivate', setUserActive(false));
adminRouter.post('/users/:id/activate', setUserActive(true));

adminRouter.post('/users/:id/reset-password', async (req, res) => {
  const id = idParam.parse(req.params.id);
  const { reveal } = parseQuery(resetPasswordQuery, req);
  if (id === req.auth!.userId) throw badRequest('Use Change password for your own account');
  const user = await db('users').where({ id }).first('id', 'active', 'role');
  if (!user) throw notFound('User not found');
  assertMayManage(req, user.role);
  if (!user.active) throw badRequest('Activate this user before resetting their password');
  res.json(await resetAndDeliver(req, id, reveal === '1', 'user.password_reset'));
});

// ---------------------------------------------------------------- audit

const auditQuery = z.object({
  entityType: z.string().max(40).optional(),
  entityId: z.string().max(64).optional(),
  actorUserId: z.coerce.number().int().positive().optional(),
  action: z.string().max(60).optional(),
  cursor: z.coerce.number().int().positive().optional(),
  limit: z.coerce.number().int().min(1).max(200).default(50),
});

adminRouter.get('/audit', async (req, res) => {
  const f = parseQuery(auditQuery, req);
  const q = db('audit_log as a').leftJoin('users as u', 'u.id', 'a.actor_user_id').select('a.*', 'u.name as actor_name').orderBy('a.id', 'desc').limit(f.limit + 1);
  if (f.entityType) q.where('a.entity_type', f.entityType);
  if (f.entityId) q.where('a.entity_id', f.entityId);
  if (f.actorUserId) q.where('a.actor_user_id', f.actorUserId);
  if (f.action) q.whereRaw('a.action LIKE ?', [`${f.action.replace(/[\\%_]/g, (c) => `\\${c}`)}%`]);
  if (f.cursor) q.where('a.id', '<', f.cursor);
  const rows = await q;
  const page = rows.slice(0, f.limit);
  const parse = (v: unknown) => (typeof v === 'string' ? JSON.parse(v) : v);
  const parsed = page.map((r: any) => ({ ...r, before: parse(r.before), after: parse(r.after) }));
  const { names, subjects } = await auditNames(parsed);
  const items: AuditRow[] = parsed.map((r: any) => ({
    id: Number(r.id),
    actorUserId: r.actor_user_id,
    actorName: r.actor_name ?? names.users[String(r.actor_user_id)] ?? null,
    action: r.action,
    entityType: r.entity_type,
    entityId: r.entity_id,
    before: r.before,
    after: r.after,
    ip: r.ip,
    createdAt: iso(r.created_at)!,
    subject: subjects.get(`${r.entity_type}:${r.entity_id}`)?.name ?? null,
    subjectDate: subjects.get(`${r.entity_type}:${r.entity_id}`)?.date ?? null,
  }));
  res.json({ items, names, nextCursor: rows.length > f.limit ? String(page[page.length - 1].id) : null });
});

/** Looks up, for one page of audit rows, the names behind every ID, so the log reads in words. */
async function auditNames(rows: { actor_user_id: number | null; actor_name: string | null; entity_type: string; entity_id: string | null; before: any; after: any }[]) {
  const ids = { users: new Set<string>(), vehicles: new Set<string>(), clients: new Set<string>(), logs: new Set<string>(), trips: new Set<string>() };
  const add = (set: Set<string>, v: unknown) => {
    if (v != null && v !== '') set.add(String(v));
  };
  for (const r of rows) {
    const bucket = { user: ids.users, vehicle: ids.vehicles, client: ids.clients, daily_log: ids.logs, trip: ids.trips }[r.entity_type];
    if (bucket) add(bucket, r.entity_id);
    if (!r.actor_name) add(ids.users, r.actor_user_id);
    for (const side of [r.before, r.after]) {
      if (!side || typeof side !== 'object') continue;
      add(ids.vehicles, side.vehicle_id ?? side.vehicleId);
      add(ids.clients, side.client_id ?? side.clientId);
      add(ids.users, side.unassignedDriverId);
    }
  }
  const pick = async (set: Set<string>, run: (list: string[]) => Promise<any[]>) => (set.size ? run([...set]) : []);
  const [users, vehicles, clients, logs, trips] = await Promise.all([
    pick(ids.users, (l) => db('users').whereIn('id', l).select('id', 'name')),
    pick(ids.vehicles, (l) => db('vehicles').whereIn('id', l).select('id', 'plate_number as name')),
    pick(ids.clients, (l) => db('clients').whereIn('id', l).select('id', 'name')),
    pick(ids.logs, (l) => db('daily_logs as l').join('users as u', 'u.id', 'l.driver_id').whereIn('l.id', l).select('l.id', 'u.name', 'l.log_date as date')),
    pick(ids.trips, (l) => db('trips as t').join('users as u', 'u.id', 't.driver_id').whereIn('t.id', l).select('t.id', 'u.name', 't.log_date as date')),
  ]);
  // Not found any more: deleted together with a client, whose own entry kept their names
  if (users.length < ids.users.size || vehicles.length < ids.vehicles.size || clients.length < ids.clients.size) {
    for (const row of await db('audit_log').where({ action: 'client.deleted' }).select('entity_id', 'before')) {
      const gone = typeof row.before === 'string' ? JSON.parse(row.before) : row.before;
      const keep = (set: Set<string>, found: any[], list: any[] = []) => found.push(...list.filter((x) => set.has(String(x.id))));
      keep(ids.users, users, gone.drivers);
      keep(ids.vehicles, vehicles, gone.vehicles);
      keep(ids.clients, clients, [{ id: row.entity_id, name: gone.name }]);
    }
  }
  const toMap = (list: any[]) => Object.fromEntries(list.map((x) => [String(x.id), x.name as string]));
  const names: AuditNames = { users: toMap(users), vehicles: toMap(vehicles), clients: toMap(clients) };
  const subjects = new Map<string, { name: string; date: string | null }>();
  const put = (type: string, list: any[]) => list.forEach((x) => subjects.set(`${type}:${x.id}`, { name: x.name, date: x.date ? String(x.date).slice(0, 10) : null }));
  put('user', users);
  put('vehicle', vehicles);
  put('client', clients);
  put('daily_log', logs);
  put('trip', trips);
  return { names, subjects };
}
