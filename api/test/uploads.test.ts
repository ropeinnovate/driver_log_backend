import { beforeEach, describe, expect, it } from 'vitest';
import { addDays, todayLocal } from '../src/lib/time.js';
import { db, lastOtp, loginAs, makeAdmin, makeClient, makeDriver, makeVehicle, resetDb } from './helpers.js';

const csv = (rows: string[][]) => Buffer.from(rows.map((r) => r.join(',')).join('\n'));

async function upload(admin: Awaited<ReturnType<typeof loginAs>>, type: string, content: Buffer) {
  return admin.post(`/api/admin/uploads/${type}`).attach('file', content, `${type}.csv`);
}

const waitFor = async (fn: () => Promise<boolean>, ms = 20_000) => {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await fn()) return;
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error('timed out');
};

describe('bulk uploads', () => {
  beforeEach(resetDb);

  it('serves templates', async () => {
    const admin = await loginAs((await makeAdmin()).phone);
    const r = await admin.get('/api/admin/uploads/templates/drivers.csv');
    expect(r.text.split('\n')[0]).toBe('name,phone,email,staff_id,client,plate_number');
  });

  it('shows errors by row and saves nothing when a file is invalid', async () => {
    const c = await makeClient('Acme');
    const v = await makeVehicle(c, { plate: 'AAA-111-BB' });
    await makeDriver(c, v, { name: 'Holder' });
    await makeVehicle(c, { plate: 'CCC-333-DD' });
    const admin = await loginAs((await makeAdmin()).phone);
    const r = await upload(admin, 'drivers', csv([
      ['name', 'phone', 'email', 'staff_id', 'client', 'plate_number'],
      ['Ok One', '08031230001', '', 'S1', 'Acme', 'CCC-333-DD'],
      ['Dup Phone', '0803 123 0001', '', '', 'Acme', 'CCC-333-DD'],
      ['Taken Vehicle', '08031230003', '', '', 'Acme', 'aaa 111 bb'],
      ['Bad', '123', 'not-email', '', 'Nope', 'ZZZ'],
    ]));
    expect(r.status).toBe(201);
    const b = r.body.batch;
    expect(b.status).toBe('invalid');
    const msgs = b.errors.map((e: any) => `${e.row}:${e.column}`);
    expect(msgs).toEqual(expect.arrayContaining(['2:phone', '2:plate_number', '3:plate_number', '4:phone', '4:email', '4:client', '4:plate_number']));
    expect((await admin.post(`/api/admin/uploads/${b.id}/commit`).send({})).status).toBe(409);
    expect(await db('users').where({ role: 'driver' }).count({ n: '*' }).first()).toMatchObject({ n: 1 });
  });

  it('imports 1,000 vehicles and 1,000 drivers, then sends every driver an OTP', async () => {
    await makeClient('Acme');
    const admin = await loginAs((await makeAdmin()).phone);
    const vehicles = [['plate_number', 'client', 'tank_capacity_l', 'odometer_km']];
    const drivers = [['name', 'phone', 'email', 'staff_id', 'client', 'plate_number']];
    for (let i = 1; i <= 1000; i++) {
      const plate = `KJA-${String(i).padStart(4, '0')}-XY`;
      vehicles.push([plate, 'Acme', '60', String(20000 + i)]);
      drivers.push([`Driver ${i}`, `0809${String(1000000 + i).padStart(7, '0')}`, '', `D${i}`, 'Acme', plate]);
    }
    const vb = (await upload(admin, 'vehicles', csv(vehicles))).body.batch;
    expect(vb.errors).toEqual([]);
    expect((await admin.post(`/api/admin/uploads/${vb.id}/commit`).send({})).body.batch.result.created).toBe(1000);

    const started = Date.now();
    const db1 = (await upload(admin, 'drivers', csv(drivers))).body.batch;
    expect(db1.status).toBe('validated');
    const committed = await admin.post(`/api/admin/uploads/${db1.id}/commit`).send({});
    expect(committed.status).toBe(200);
    expect(committed.body.batch.result.created).toBe(1000);
    expect(Date.now() - started).toBeLessThan(15_000);

    await waitFor(async () => (await admin.get(`/api/admin/uploads/${db1.id}`)).body.batch.result.otp.sent === 1000, 60_000);
    const u = await db('users').where({ phone: '+2348091000001' }).first();
    expect(u.must_change_password).toBe(1);
    expect(lastOtp('+2348091000001')).toMatch(/^[A-Z0-9]{8}$/);

    // Re-uploading the same vehicles updates instead of duplicating
    const again = (await upload(admin, 'vehicles', csv(vehicles))).body.batch;
    expect(again.preview[0]._action).toBe('update');
  }, 120_000);

  it('lets two drivers swap vehicles in one file', async () => {
    const c = await makeClient('Acme');
    const v1 = await makeVehicle(c, { plate: 'ONE-001-AA' });
    const v2 = await makeVehicle(c, { plate: 'TWO-002-AA' });
    const d1 = await makeDriver(c, v1);
    const d2 = await makeDriver(c, v2);
    const admin = await loginAs((await makeAdmin()).phone);
    const b = (await upload(admin, 'drivers', csv([
      ['name', 'phone', 'email', 'staff_id', 'client', 'plate_number'],
      ['D1', d1.local, '', '', 'Acme', 'TWO-002-AA'],
      ['D2', d2.local, '', '', 'Acme', 'ONE-001-AA'],
    ]))).body.batch;
    expect(b.errors).toEqual([]);
    await admin.post(`/api/admin/uploads/${b.id}/commit`).send({}).expect(200);
    expect((await db('drivers').where({ user_id: d1.id }).first()).vehicle_id).toBe(v2);
  });

  it('imports paper logs grouped by driver and date', async () => {
    const c = await makeClient('Acme');
    const v = await makeVehicle(c, { plate: 'PAP-001-AA', capacity: 80 });
    const d = await makeDriver(c, v);
    const admin = await loginAs((await makeAdmin()).phone);
    const day = addDays(todayLocal(), -1); // paper logs are always for a past day
    const head = ['driver_phone', 'date', 'plate_number', 'odometer_start', 'start_tank_eighths', 'time', 'from', 'to', 'purpose', 'start_km', 'end_km', 'fuel_bought_l', 'tank_eighths', 'vehicle_condition', 'remarks'];
    const b = (await upload(admin, 'paper-trips', csv([
      head,
      [d.local, day, 'PAP-001-AA', '500', '8', '08:00', 'Ikeja', 'Yaba', 'Pickup', '500', '520', '', '7', 'Good', ''],
      [d.local, day, 'PAP-001-AA', '500', '8', '10:30', 'Yaba', 'Ikeja', 'Return', '520', '540', '10', '7', '', 'Late start'],
    ]))).body.batch;
    expect(b.errors).toEqual([]);
    await admin.post(`/api/admin/uploads/${b.id}/commit`).send({}).expect(200);
    const log = await db('daily_logs').where({ driver_id: d.id }).first();
    expect(log).toMatchObject({ source: 'paper', status: 'submitted', trip_count: 2, total_km: 40, vehicle_condition: 'Good' });
    expect(Number(log.total_fuel_used_l)).toBe(20); // 10 + (7-7)/8*80 + 10
    // Uploading the same day again is refused
    const again = (await upload(admin, 'paper-trips', csv([head, [d.local, day, 'PAP-001-AA', '500', '8', '08:00', 'A', 'B', 'C', '500', '510', '', '7', '', '']]))).body.batch;
    expect(again.status).toBe('invalid');
  });
});
