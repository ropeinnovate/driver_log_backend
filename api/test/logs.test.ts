import { beforeEach, describe, expect, it } from 'vitest';
import { db, loginAs, makeClient, makeDriver, makeVehicle, resetDb, tripFor, uuid } from './helpers.js';
import { addDays, todayLocal } from '../src/lib/time.js';
import { fuelUsed } from '../src/modules/logs/service.js';

async function setup() {
  const c = await makeClient();
  const v = await makeVehicle(c, { capacity: 64, odometer: 10000 });
  const d = await makeDriver(c, v);
  return { c, v, d, s: await loginAs(d.phone) };
}

describe('fuel estimate', () => {
  it('uses tank change times capacity plus fuel bought, never negative', () => {
    expect(fuelUsed(8, 6, 64, null)).toBe(16);
    expect(fuelUsed(2, 8, 64, 50)).toBe(2); // refuelled 50 L, gauge up 6/8 (48 L)
    expect(fuelUsed(4, 8, 64, 10)).toBe(0);
  });
});

describe('driver logs and trips', () => {
  beforeEach(resetDb);

  it('opens a log with suggestions, records trips and computes totals', async () => {
    const { s } = await setup();
    const today = await s.get('/api/me/today');
    expect(today.body.log).toBeNull();
    expect(today.body.defaults.suggestedOdometerStart).toBe(10000);

    const logId = uuid();
    const open = await s.put(`/api/me/logs/${logId}`).send({ logDate: todayLocal(), odometerStart: 10000, startTankEighths: 8 });
    expect(open.status).toBe(200);
    expect(open.body.log.odometerMismatch).toBe(false);

    await s.put(`/api/me/logs/${logId}/trips/${uuid()}`).send(await tripFor(s, { startKm: 10000, endKm: 10040, tankEighths: 6 })).expect(200);
    const r = await s.put(`/api/me/logs/${logId}/trips/${uuid()}`).send(await tripFor(s, { startKm: 10045, endKm: 10100, tankEighths: 8, fuelBoughtL: 40, tripTime: new Date(Date.now() + 60_000).toISOString() }));
    const log = r.body.log;
    expect(log.tripCount).toBe(2);
    expect(log.totalKm).toBe(95);
    expect(log.trips[0].fuelUsedL).toBe(16);
    expect(log.trips[1].fuelUsedL).toBe(24); // (6-8)/8*64 + 40
    expect(log.totalFuelUsedL).toBe(40);
    expect(log.totalFuelBoughtL).toBe(40);
    expect(log.trips[1].startKmMismatch).toBe(true); // 10045 != previous end 10040
  });

  it('flags an odometer start that differs from the last reading, without blocking', async () => {
    const { s } = await setup();
    const r = await s.put(`/api/me/logs/${uuid()}`).send({ logDate: todayLocal(), odometerStart: 12345, startTankEighths: 4 });
    expect(r.status).toBe(200);
    expect(r.body.log.odometerMismatch).toBe(true);
  });

  it('rejects end km lower than start km', async () => {
    const { s } = await setup();
    const logId = uuid();
    await s.put(`/api/me/logs/${logId}`).send({ logDate: todayLocal(), odometerStart: 10000, startTankEighths: 8 });
    const r = await s.put(`/api/me/logs/${logId}/trips/${uuid()}`).send(await tripFor(s, { startKm: 100, endKm: 50 }));
    expect(r.status).toBe(400);
    expect(r.body.error.fields.endKm).toBeDefined();
  });

  it('repeating a trip PUT never creates a duplicate', async () => {
    const { s } = await setup();
    const logId = uuid();
    const tripId = uuid();
    await s.put(`/api/me/logs/${logId}`).send({ logDate: todayLocal(), odometerStart: 10000, startTankEighths: 8 });
    for (let i = 0; i < 3; i++) await s.put(`/api/me/logs/${logId}/trips/${tripId}`).send(await tripFor(s)).expect(200);
    expect(await db('trips').count({ n: '*' }).first()).toMatchObject({ n: 1 });
    // Repeating log creation is also safe
    expect((await s.put(`/api/me/logs/${logId}`).send({ logDate: todayLocal(), odometerStart: 10000, startTankEighths: 8 })).status).toBe(200);
  });

  it('one log per driver per day; future and old dates refused', async () => {
    const { s } = await setup();
    await s.put(`/api/me/logs/${uuid()}`).send({ logDate: todayLocal(), odometerStart: 10000, startTankEighths: 8 }).expect(200);
    const dup = await s.put(`/api/me/logs/${uuid()}`).send({ logDate: todayLocal(), odometerStart: 10000, startTankEighths: 8 });
    expect(dup.status).toBe(409);
    expect(dup.body.error.fields.existingLogId).toBeDefined();
    expect((await s.put(`/api/me/logs/${uuid()}`).send({ logDate: addDays(todayLocal(), 1), odometerStart: 1, startTankEighths: 1 })).status).toBe(400);
    expect((await s.put(`/api/me/logs/${uuid()}`).send({ logDate: addDays(todayLocal(), -30), odometerStart: 1, startTankEighths: 1 })).status).toBe(400);
  });

  it('submit locks the log, is idempotent, and moves the vehicle odometer', async () => {
    const { s, v } = await setup();
    const logId = uuid();
    await s.put(`/api/me/logs/${logId}`).send({ logDate: todayLocal(), odometerStart: 10000, startTankEighths: 8 });
    const tripId = uuid();
    await s.put(`/api/me/logs/${logId}/trips/${tripId}`).send(await tripFor(s, { endKm: 10080 }));
    const sub = await s.post(`/api/me/logs/${logId}/submit`).send({ confirmedAt: new Date().toISOString(), remarks: 'All good' });
    expect(sub.body.log.status).toBe('submitted');
    expect(sub.body.log.remarks).toBe('All good');
    expect((await s.post(`/api/me/logs/${logId}/submit`).send({ confirmedAt: new Date().toISOString() })).status).toBe(200);
    expect((await s.put(`/api/me/logs/${logId}/trips/${uuid()}`).send(await tripFor(s))).status).toBe(409);
    expect((await s.delete(`/api/me/logs/${logId}/trips/${tripId}`)).status).toBe(409);
    expect((await s.put(`/api/me/logs/${logId}`).send({ logDate: todayLocal(), odometerStart: 1, startTankEighths: 1 })).status).toBe(409);
    // A retried sync of an already-saved trip is accepted silently
    expect((await s.put(`/api/me/logs/${logId}/trips/${tripId}`).send(await tripFor(s, { endKm: 10080 }))).status).toBe(200);
    expect((await db('vehicles').where({ id: v }).first()).last_odometer_km).toBe(10080);
    const next = await s.get('/api/me/today');
    expect(next.body.defaults.suggestedOdometerStart).toBe(10080);
  });

  it('driver without a vehicle cannot open a log', async () => {
    const c = await makeClient();
    const d = await makeDriver(c, null);
    const s = await loginAs(d.phone);
    expect((await s.put(`/api/me/logs/${uuid()}`).send({ logDate: todayLocal(), odometerStart: 1, startTankEighths: 1 })).status).toBe(409);
  });
});
