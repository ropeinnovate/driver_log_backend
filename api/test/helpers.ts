import request from 'supertest';
import { createApp } from '../src/app.js';
import { db } from '../src/db/knex.js';
import { hashPassword } from '../src/lib/crypto.js';
import { consoleOutbox } from '../src/modules/notifications/channels.js';

export const app = createApp();
export const PASSWORD = 'Password1';

const TABLES = ['message_deliveries', 'upload_batches', 'audit_log', 'trips', 'daily_logs', 'odometer_photos', 'sessions', 'drivers', 'vehicles', 'users', 'clients'];

export async function resetDb() {
  await db.raw('SET FOREIGN_KEY_CHECKS = 0');
  for (const t of TABLES) await db.raw(`TRUNCATE TABLE \`${t}\``);
  await db.raw('SET FOREIGN_KEY_CHECKS = 1');
  consoleOutbox.length = 0;
}

let seq = 0;
const next = () => ++seq;

export async function makeClient(name = `Client ${next()}`) {
  const [id] = await db('clients').insert({ name });
  return id as number;
}

export async function makeVehicle(clientId: number, opts: { plate?: string; capacity?: number; odometer?: number | null } = {}) {
  const [id] = await db('vehicles').insert({
    plate_number: opts.plate ?? `TST-${String(next()).padStart(3, '0')}-AA`,
    client_id: clientId,
    tank_capacity_l: opts.capacity ?? 64,
    last_odometer_km: opts.odometer === undefined ? 10000 : opts.odometer,
  });
  return id as number;
}

const phone = () => `+23480${String(30000000 + next()).padStart(8, '0')}`;

export async function makeDriver(clientId: number, vehicleId: number | null, opts: { name?: string; password?: string | null; mustChange?: boolean } = {}) {
  const p = phone();
  const [id] = await db('users').insert({
    name: opts.name ?? `Driver ${next()}`,
    phone: p,
    role: 'driver',
    password_hash: opts.password === null ? null : await hashPassword(opts.password ?? PASSWORD),
    must_change_password: opts.mustChange ?? false,
  });
  await db('drivers').insert({ user_id: id, client_id: clientId, vehicle_id: vehicleId });
  return { id: id as number, phone: p, local: `0${p.slice(4)}` };
}

/** A super admin by default (can do everything); pass 'admin' for an ordinary admin. */
export async function makeAdmin(role: 'admin' | 'super_admin' = 'super_admin') {
  const p = phone();
  const [id] = await db('users').insert({ name: `Admin ${next()}`, phone: p, role, password_hash: await hashPassword(PASSWORD), must_change_password: false });
  return { id: id as number, phone: p, local: `0${p.slice(4)}` };
}

/** A supertest agent that keeps cookies and sends the CSRF header. */
export function agent() {
  const a = request.agent(app);
  const wrap = (method: 'get' | 'post' | 'put' | 'patch' | 'delete') => (url: string) => a[method](url).set('X-Requested-With', 'logbook');
  return { get: wrap('get'), post: wrap('post'), put: wrap('put'), patch: wrap('patch'), delete: wrap('delete'), raw: a };
}

export async function loginAs(phoneNumber: string, password = PASSWORD) {
  const a = agent();
  const res = await a.post('/api/auth/login').send({ phone: phoneNumber, password });
  if (res.status !== 200) throw new Error(`login failed: ${res.status} ${JSON.stringify(res.body)}`);
  return a;
}

/** Last OTP sent by the console SMS channel to a number. */
export function lastOtp(toE164: string): string {
  const msg = [...consoleOutbox].reverse().find((m) => m.channel === 'sms' && m.to === toE164);
  const match = msg?.text.match(/one-time password is ([A-Z0-9]{8})/);
  if (!match) throw new Error(`No OTP sent to ${toE164}`);
  return match[1];
}

export const uuid = () => crypto.randomUUID();

type Agent = ReturnType<typeof agent>;

/** A tiny file that starts like a real JPEG; each one is different unless told otherwise. */
export const jpeg = (content: string = uuid()) => Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.from(content)]);

export async function uploadPhoto(s: Agent, opts: { id?: string; file?: Buffer; takenAt?: string } = {}) {
  const id = opts.id ?? uuid();
  await s.put(`/api/me/photos/${id}`).field('takenAt', opts.takenAt ?? new Date().toISOString()).attach('file', opts.file ?? jpeg(), 'odometer.jpg').expect(200);
  return id;
}

/** A trip of 30 minutes, with both odometer photos already uploaded. */
export async function tripFor(s: Agent, over: Partial<Record<string, unknown>> = {}) {
  return tripBody({ startPhotoId: await uploadPhoto(s), endPhotoId: await uploadPhoto(s), ...over });
}

export function tripBody(over: Partial<Record<string, unknown>> = {}) {
  const now = new Date().toISOString();
  const endTime = new Date(Date.parse((over.tripTime as string) ?? now) + 30 * 60_000).toISOString();
  return { tripTime: now, endTime, startPhotoId: uuid(), endPhotoId: uuid(), fromLocation: 'Ikeja', toLocation: 'Lekki', purpose: 'Staff pickup', startKm: 10000, endKm: 10030, fuelBoughtL: null, tankEighths: 6, confirmedAt: now, ...over };
}

export { db };

/** mysql2 returns JSON columns already parsed; older servers return strings. */
export const asJson = (v: unknown) => (typeof v === 'string' ? JSON.parse(v) : v);
