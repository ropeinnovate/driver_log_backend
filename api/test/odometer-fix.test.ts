import { beforeEach, describe, expect, it } from 'vitest';
import { db, loginAs, makeAdmin, makeClient, makeDriver, makeVehicle, resetDb, tripFor, uuid } from './helpers.js';
import { addDays, todayLocal } from '../src/lib/time.js';

async function setup() {
  const c = await makeClient();
  const v = await makeVehicle(c, { capacity: 64, odometer: 10000 });
  const d = await makeDriver(c, v);
  const a = await makeAdmin();
  const s = await loginAs(d.phone);
  const day = async (logDate: string, start: number, end: number) => {
    const logId = uuid(), tripId = uuid();
    await s.put(`/api/me/logs/${logId}`).send({ logDate, odometerStart: start, startTankEighths: 8 }).expect(200);
    await s.put(`/api/me/logs/${logId}/trips/${tripId}`).send(await tripFor(s, { startKm: start, endKm: end })).expect(200);
    await s.post(`/api/me/logs/${logId}/submit`).send({ confirmedAt: new Date().toISOString() }).expect(200);
    return { logId, tripId };
  };
  const last = async () => (await db('vehicles').where({ id: v }).first('last_odometer_km')).last_odometer_km;
  const flag = async (id: string) => !!(await db('daily_logs').where({ id }).first('odometer_mismatch')).odometer_mismatch;
  return { v, s, admin: await loginAs(a.phone), day, last, flag };
}
const today = todayLocal();
const yesterday = addDays(today, -1);

describe('correcting a wrong odometer reading', () => {
  beforeEach(resetDb);

  it('lowers the vehicle reading when the wrong end km is corrected', async () => {
    const { s, admin, day, last } = await setup();
    const { tripId } = await day(yesterday, 10000, 99999);
    expect(await last()).toBe(99999);
    await admin.patch(`/api/admin/trips/${tripId}`).send({ endKm: 10050, reason: 'typo' }).expect(200);
    expect(await last()).toBe(10050);
    expect((await s.get('/api/me/today')).body.defaults.suggestedOdometerStart).toBe(10050);
  });

  it('uses the latest log when an older one is corrected', async () => {
    const { admin, day, last } = await setup();
    const { tripId } = await day(yesterday, 10000, 99999);
    await day(today, 10050, 10090);
    await admin.patch(`/api/admin/trips/${tripId}`).send({ endKm: 10050, reason: 'typo' }).expect(200);
    expect(await last()).toBe(10090);
  });

  it('keeps a reading an admin typed on the vehicle', async () => {
    const { v, admin, day, last } = await setup();
    const { tripId } = await day(yesterday, 10000, 10050);
    await db('vehicles').where({ id: v }).update({ last_odometer_km: 10500 });
    await admin.patch(`/api/admin/trips/${tripId}`).send({ endKm: 10040, reason: 'typo' }).expect(200);
    expect(await last()).toBe(10500);
  });

  it('still moves the reading up when a correction is higher', async () => {
    const { admin, day, last } = await setup();
    const { tripId } = await day(yesterday, 10000, 10050);
    await admin.patch(`/api/admin/trips/${tripId}`).send({ endKm: 10080, reason: 'typo' }).expect(200);
    expect(await last()).toBe(10080);
  });

  it('clears the next log\'s mismatch once the wrong end km is corrected', async () => {
    const { admin, day, flag } = await setup();
    const { tripId } = await day(yesterday, 10000, 99999);
    const { logId } = await day(today, 10050, 10090);
    expect(await flag(logId)).toBe(true);
    await admin.patch(`/api/admin/trips/${tripId}`).send({ endKm: 10050, reason: 'typo' }).expect(200);
    expect(await flag(logId)).toBe(false);
  });

  it('clears a log\'s own mismatch once its odometer start is corrected', async () => {
    const { admin, day, flag } = await setup();
    await day(yesterday, 10000, 10050);
    const { logId } = await day(today, 10060, 10090);
    expect(await flag(logId)).toBe(true);
    await admin.patch(`/api/admin/logs/${logId}`).send({ odometerStart: 10050, reason: 'typo' }).expect(200);
    expect(await flag(logId)).toBe(false);
  });

  it('lets go of the wrong reading when the log is reopened for the driver to fix', async () => {
    const { s, admin, day, last } = await setup();
    await day(addDays(today, -2), 10000, 10020);
    const { logId, tripId } = await day(yesterday, 10020, 99999);
    await admin.patch(`/api/admin/logs/${logId}`).send({ status: 'open', reason: 'driver to fix' }).expect(200);
    expect(await last()).toBe(10020);
    await s.put(`/api/me/logs/${logId}/trips/${tripId}`).send(await tripFor(s, { startKm: 10020, endKm: 10050 })).expect(200);
    await s.post(`/api/me/logs/${logId}/submit`).send({ confirmedAt: new Date().toISOString() }).expect(200);
    expect(await last()).toBe(10050);
  });

  it('leaves the vehicle alone when the corrected log was never submitted', async () => {
    const { v, s, admin, day, last } = await setup();
    await day(yesterday, 10000, 10050);
    await db('vehicles').where({ id: v }).update({ last_odometer_km: 10500 });
    const logId = uuid();
    await s.put(`/api/me/logs/${logId}`).send({ logDate: today, odometerStart: 10500, startTankEighths: 8 }).expect(200);
    await admin.patch(`/api/admin/logs/${logId}`).send({ odometerStart: 10400, reason: 'typo' }).expect(200);
    expect(await last()).toBe(10500);
  });
});
