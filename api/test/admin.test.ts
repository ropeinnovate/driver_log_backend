import { beforeEach, describe, expect, it } from 'vitest';
import { parse } from 'csv-parse/sync';
import { db, loginAs, makeAdmin, makeClient, makeDriver, makeVehicle, resetDb, tripFor, uuid, asJson } from './helpers.js';
import { todayLocal } from '../src/lib/time.js';

async function driverWithTrips(clientId: number, trips: { purpose: string; km: number; fuel?: number | null }[]) {
  const v = await makeVehicle(clientId, { odometer: 1000 });
  const d = await makeDriver(clientId, v);
  const s = await loginAs(d.phone);
  const logId = uuid();
  await s.put(`/api/me/logs/${logId}`).send({ logDate: todayLocal(), odometerStart: 1000, startTankEighths: 8 }).expect(200);
  let km = 1000;
  let t = Date.now() - 3600_000;
  for (const trip of trips) {
    await s
      .put(`/api/me/logs/${logId}/trips/${uuid()}`)
      .send(await tripFor(s, { purpose: trip.purpose, startKm: km, endKm: km + trip.km, fuelBoughtL: trip.fuel ?? null, tankEighths: 7, tripTime: new Date((t += 60_000)).toISOString() }))
      .expect(200);
    km += trip.km;
  }
  return { d, v, logId, s };
}

describe('admin reports', () => {
  beforeEach(resetDb);

  it('CSV export contains exactly the filtered rows of the trip list', async () => {
    const c = await makeClient();
    const a = await driverWithTrips(c, [{ purpose: 'Staff pickup', km: 10 }, { purpose: 'Bank run', km: 50, fuel: 20 }, { purpose: 'Staff dropoff', km: 5 }]);
    await driverWithTrips(c, [{ purpose: 'Staff pickup', km: 70 }]);
    const admin = await loginAs((await makeAdmin()).phone);

    const filters = `driverIds=${a.d.id}&purpose=staff&distanceMin=6&dateFrom=${todayLocal()}`;
    const list = await admin.get(`/api/admin/trips?${filters}`);
    expect(list.status).toBe(200);
    expect(list.body.items.map((t: any) => t.purpose)).toEqual(['Staff pickup']);

    const csv = await admin.get(`/api/admin/trips/export.csv?${filters}`);
    expect(csv.headers['content-type']).toMatch(/text\/csv/);
    const rows = parse(csv.text.replace(/^\uFEFF/, ''), { columns: true });
    expect(rows).toHaveLength(list.body.items.length);
    expect(rows[0].Purpose).toBe('Staff pickup');

    const all = await admin.get('/api/admin/trips');
    const allCsv = parse((await admin.get('/api/admin/trips/export.csv')).text.replace(/^\uFEFF/, ''), { columns: true });
    expect(allCsv).toHaveLength(all.body.items.length);
    expect(all.body.items).toHaveLength(4);
  });

  it('fuel filters and keyset pagination work', async () => {
    const c = await makeClient();
    await driverWithTrips(c, [{ purpose: 'A', km: 1 }, { purpose: 'B', km: 2, fuel: 30 }, { purpose: 'C', km: 3 }]);
    const admin = await loginAs((await makeAdmin()).phone);
    const bought = await admin.get('/api/admin/trips?fuelBoughtMin=1');
    expect(bought.body.items.map((t: any) => t.purpose)).toEqual(['B']);
    const none = await admin.get('/api/admin/trips?fuelBoughtMax=0');
    expect(none.body.items).toHaveLength(2);

    const p1 = await admin.get('/api/admin/trips?limit=2');
    expect(p1.body.items).toHaveLength(2);
    const p2 = await admin.get(`/api/admin/trips?limit=2&cursor=${p1.body.nextCursor}`);
    expect(p2.body.items).toHaveLength(1);
    expect(p2.body.nextCursor).toBeNull();
    const ids = [...p1.body.items, ...p2.body.items].map((t: any) => t.id);
    expect(new Set(ids).size).toBe(3);
  });

  it('summary totals match the trips', async () => {
    const c = await makeClient();
    const a = await driverWithTrips(c, [{ purpose: 'A', km: 10 }, { purpose: 'B', km: 20, fuel: 5 }]);
    const b = await driverWithTrips(c, [{ purpose: 'C', km: 7 }]);
    const admin = await loginAs((await makeAdmin()).phone);
    for (const groupBy of ['driver', 'vehicle', 'day', 'week', 'month']) {
      const r = await admin.get(`/api/admin/reports/summary?groupBy=${groupBy}`);
      expect(r.status, groupBy).toBe(200);
      expect(r.body.totals).toMatchObject({ trips: 3, logs: 2, totalKm: 37, fuelBoughtL: 5 });
    }
    const byDriver = await admin.get('/api/admin/reports/summary?groupBy=driver');
    expect(byDriver.body.rows.map((r: any) => r.key).sort()).toEqual([String(a.d.id), String(b.d.id)].sort());
  });

  it('admin correction recomputes the log and is audited with before/after and reason', async () => {
    const c = await makeClient();
    const { logId, s } = await driverWithTrips(c, [{ purpose: 'A', km: 10 }]);
    await s.post(`/api/me/logs/${logId}/submit`).send({ confirmedAt: new Date().toISOString() }).expect(200);
    const admin = await loginAs((await makeAdmin()).phone);
    const trip = (await admin.get(`/api/admin/logs/${logId}`)).body.log.trips[0];
    const r = await admin.patch(`/api/admin/trips/${trip.id}`).send({ endKm: trip.startKm + 25, reason: 'Driver typo' });
    expect(r.status).toBe(200);
    expect(r.body.log.totalKm).toBe(25);
    const entry = await db('audit_log').where({ action: 'trip.corrected' }).first();
    expect(asJson(entry.before)).toMatchObject({ end_km: trip.endKm });
    expect(asJson(entry.after)).toMatchObject({ end_km: trip.startKm + 25, reason: 'Driver typo' });
    expect((await admin.patch(`/api/admin/trips/${trip.id}`).send({ endKm: 1 })).status).toBe(400); // reason required
  });

  it('the audit list names who and what each entry is about, never just IDs', async () => {
    const c = await makeClient('Dangote');
    const { logId, s, d } = await driverWithTrips(c, [{ purpose: 'A', km: 10 }]);
    await s.post(`/api/me/logs/${logId}/submit`).send({ confirmedAt: new Date().toISOString() }).expect(200);
    const admin = await loginAs((await makeAdmin()).phone);
    const trip = (await admin.get(`/api/admin/logs/${logId}`)).body.log.trips[0];
    await admin.patch(`/api/admin/trips/${trip.id}`).send({ endKm: trip.startKm + 25, reason: 'Driver typo' }).expect(200);
    const other = await makeVehicle(c, { plate: 'KJA-456-CD' });
    await admin.put(`/api/admin/drivers/${d.id}/vehicle`).send({ vehicleId: other }).expect(200);

    const res = await admin.get('/api/admin/audit');
    expect(res.status).toBe(200);
    const driverName = (await db('users').where({ id: d.id }).first('name')).name;
    const byAction = (a: string) => res.body.items.find((i: { action: string }) => i.action === a);
    expect(byAction('trip.corrected')).toMatchObject({ subject: driverName, subjectDate: todayLocal() });
    expect(byAction('log.submitted')).toMatchObject({ subject: driverName, subjectDate: todayLocal() });
    expect(byAction('driver.vehicle_assigned')).toMatchObject({ subject: driverName });
    expect(res.body.names.vehicles[String(other)]).toBe('KJA-456-CD');
  });
});

describe('admin user management', () => {
  beforeEach(resetDb);

  it('one vehicle cannot be assigned to two active drivers (API and database)', async () => {
    const c = await makeClient();
    const v = await makeVehicle(c);
    await makeDriver(c, v, { name: 'First Driver' });
    const admin = await loginAs((await makeAdmin()).phone);
    const r = await admin.post('/api/admin/drivers').send({ name: 'Second', phone: '08031112222', clientId: c, vehicleId: v });
    expect(r.status).toBe(409);
    expect(r.body.error.message).toContain('First Driver');
    const other = await makeDriver(c, null);
    expect((await admin.put(`/api/admin/drivers/${other.id}/vehicle`).send({ vehicleId: v })).status).toBe(409);
    await expect(db('drivers').where({ user_id: other.id }).update({ vehicle_id: v })).rejects.toThrow(/Duplicate/);
  });

  it('deactivating a driver keeps logs and frees the vehicle', async () => {
    const c = await makeClient();
    const { d, v, logId } = await driverWithTrips(c, [{ purpose: 'A', km: 1 }]);
    const admin = await loginAs((await makeAdmin()).phone);
    await admin.post(`/api/admin/users/${d.id}/deactivate`).send({}).expect(200);
    expect(await db('daily_logs').where({ id: logId }).first()).toBeTruthy();
    const r = await admin.post('/api/admin/drivers').send({ name: 'New', phone: '08031113333', clientId: c, vehicleId: v });
    expect(r.status).toBe(201);
    expect(r.body.otp.delivered[0].status).toBe('sent');
    // Re-activating the old driver now conflicts on the vehicle
    expect((await admin.post(`/api/admin/users/${d.id}/activate`).send({})).status).toBe(409);
  });

  it('rejects duplicate phone numbers in any format', async () => {
    const c = await makeClient();
    const d = await makeDriver(c, null);
    const admin = await loginAs((await makeAdmin()).phone);
    const r = await admin.post('/api/admin/drivers').send({ name: 'Dup', phone: d.local, clientId: c });
    expect(r.status).toBe(409);
  });
});
