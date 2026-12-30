import { inflateRawSync } from 'node:zlib';
import { beforeEach, describe, expect, it } from 'vitest';
import { parse } from 'csv-parse/sync';
import { addDays, localDateTimeToUtc, todayLocal } from '../src/lib/time.js';
import { db, jpeg, loginAs, makeAdmin, makeClient, makeDriver, makeVehicle, resetDb, tripBody, tripFor, uploadPhoto, uuid } from './helpers.js';

const today = todayLocal();
const yesterday = addDays(today, -1);
const at = (day: string, hhmm: string) => localDateTimeToUtc(day, hhmm).toISOString();

async function setup(odometer: number | null = 10000) {
  const c = await makeClient('MTN');
  const v = await makeVehicle(c, { capacity: 64, odometer });
  await db('vehicles').where({ id: v }).update({ preset_odometer_km: odometer });
  const d = await makeDriver(c, v);
  const s = await loginAs(d.phone);
  const admin = await loginAs((await makeAdmin('admin')).phone);
  const open = async (logDate = today, extra = {}) => {
    const id = uuid();
    return { id, res: await s.put(`/api/me/logs/${id}`).send({ logDate, startTankEighths: 8, ...extra }) };
  };
  const trip = async (logId: string, over = {}) => {
    const id = uuid();
    const res = await s.put(`/api/me/logs/${logId}/trips/${id}`).send(await tripFor(s, over));
    return { id, res, trip: res.body.log?.trips.find((t: any) => t.id === id) };
  };
  const submit = async (logId: string, confirmedAt = new Date().toISOString()) => (await s.post(`/api/me/logs/${logId}/submit`).send({ confirmedAt }).expect(200)).body.log;
  return { c, v, d, s, admin, open, trip, submit };
}

beforeEach(resetDb);

describe('the admin\'s odometer reading', () => {
  it('starts the log from the recorded reading, and stays as the admin set it', async () => {
    const { v, admin, open, trip, submit } = await setup();
    const { id, res } = await open();
    expect(res.status).toBe(200);
    expect(res.body.log).toMatchObject({ odometerStart: 10000, odometerMismatch: false });
    await trip(id, { startKm: 10000, endKm: 10040 });
    await submit(id);
    const vehicle = async () => (await admin.get('/api/admin/vehicles')).body.items[0];
    expect(await vehicle()).toMatchObject({ presetOdometerKm: 10000, lastOdometerKm: 10040 });
    // Saving the vehicle form without a new reading leaves the preset alone; a new reading replaces it
    await admin.patch(`/api/admin/vehicles/${v}`).send({ tankCapacityL: 70, lastOdometerKm: 10040 }).expect(200);
    expect(await vehicle()).toMatchObject({ presetOdometerKm: 10000 });
    await admin.patch(`/api/admin/vehicles/${v}`).send({ lastOdometerKm: 10055 }).expect(200);
    expect(await vehicle()).toMatchObject({ presetOdometerKm: 10055, lastOdometerKm: 10055 });
  });

  it('asks for a reading only when the vehicle has none', async () => {
    const { open } = await setup(null);
    const { res } = await open();
    expect(res.status).toBe(400);
    expect(res.body.error.fields.odometerStart).toBeDefined();
    expect((await open(today, { odometerStart: 500 })).res.body.log).toMatchObject({ odometerStart: 500, odometerMismatch: false });
  });

  it('uses the reading from before the day when a missed day is filled in later', async () => {
    const { open, trip } = await setup();
    const first = await open(addDays(today, -3));
    await trip(first.id, { startKm: 10000, endKm: 10020 });
    const last = await open(today);
    await trip(last.id, { startKm: 10050, endKm: 10090 });
    expect((await open(yesterday)).res.body.log.odometerStart).toBe(10020);
    expect((await open(addDays(today, -5))).res.body.log.odometerStart).toBe(10000);
  });

  it('corrects the next day\'s start when an admin corrects the reading it came from', async () => {
    const { admin, open, trip, submit } = await setup();
    const a = await open(yesterday);
    const wrong = await trip(a.id, { startKm: 10000, endKm: 99999 });
    await submit(a.id);
    const b = await open(today);
    expect(b.res.body.log.odometerStart).toBe(99999);
    expect((await trip(b.id, { startKm: 10050, endKm: 10070 })).trip.flags).toEqual(['reading_went_back']);
    await admin.patch(`/api/admin/trips/${wrong.id}`).send({ endKm: 10050, reason: 'typo' }).expect(200);
    const log = (await admin.get(`/api/admin/logs/${b.id}`)).body.log;
    expect(log).toMatchObject({ odometerStart: 10050, odometerMismatch: false, flaggedTripCount: 0 });
    expect(log.trips[0].flags).toEqual([]);
  });
});

describe('odometer photos', () => {
  it('are required at the start and end of every trip', async () => {
    const { s, open } = await setup();
    const { id } = await open();
    const put = (body: object) => s.put(`/api/me/logs/${id}/trips/${uuid()}`).send(body);
    const none = await put(tripBody({ startPhotoId: undefined, endPhotoId: undefined }));
    expect(none.status).toBe(400);
    expect(Object.keys(none.body.error.fields)).toEqual(expect.arrayContaining(['startPhotoId', 'endPhotoId']));
    expect((await put(tripBody())).body.error.fields.startPhotoId).toBeDefined(); // never uploaded
    const p = await uploadPhoto(s);
    expect((await put(tripBody({ startPhotoId: p, endPhotoId: p }))).body.error.fields.endPhotoId).toBeDefined();
    const ok = await tripFor(s);
    expect((await put(ok)).status).toBe(200);
    expect((await put(await tripFor(s, { startPhotoId: ok.endPhotoId }))).body.error.fields.startPhotoId).toMatch(/new photo/);
  });

  it('can be seen by the driver who took them and by admins, not by other drivers', async () => {
    const { c, s, admin, open, trip } = await setup();
    const file = jpeg('odometer 10000');
    const startPhotoId = await uploadPhoto(s, { file });
    const { id } = await open();
    const { id: tripId } = await trip(id, { startPhotoId });
    const row = (await admin.get('/api/admin/trips')).body.items[0];
    expect(row).toMatchObject({ id: tripId, startPhoto: { id: startPhotoId, reused: false }, startKm: 10000 });
    for (const [who, path] of [[admin, 'admin'], [s, 'me']] as const) {
      const res = await who.get(`/api/${path}/photos/${startPhotoId}`).buffer(true);
      expect(res.status).toBe(200);
      expect(res.headers['content-type']).toBe('image/jpeg');
      expect(res.headers['cache-control']).toBe('no-store');
      expect(Buffer.compare(res.body, file)).toBe(0);
    }
    const other = await loginAs((await makeDriver(c, null)).phone);
    expect((await other.get(`/api/me/photos/${startPhotoId}`)).status).toBe(404);
    expect((await other.get(`/api/admin/photos/${startPhotoId}`)).status).toBe(403);
    // Nor can another driver put them on a trip
    const v2 = await makeVehicle(c);
    const d2 = await loginAs((await makeDriver(c, v2)).phone);
    const log2 = uuid();
    await d2.put(`/api/me/logs/${log2}`).send({ logDate: today, startTankEighths: 8 }).expect(200);
    const stolen = await d2.put(`/api/me/logs/${log2}/trips/${uuid()}`).send(await tripFor(d2, { startPhotoId: await uploadPhoto(s) }));
    expect(stolen.status).toBe(400);
  });

  it('can be sent again after a lost reply, but one id never means two pictures', async () => {
    const { c, s } = await setup();
    const id = uuid();
    const file = jpeg();
    await uploadPhoto(s, { id, file });
    await uploadPhoto(s, { id, file });
    expect(await db('odometer_photos').first()).toMatchObject({ id, reused: 0 });
    expect(await db('odometer_photos').count({ n: '*' }).first()).toEqual({ n: 1 });
    const send = (who: typeof s, f: Buffer) => who.put(`/api/me/photos/${id}`).field('takenAt', new Date().toISOString()).attach('file', f, 'a.jpg');
    expect((await send(s, jpeg())).status).toBe(409);
    expect((await send(await loginAs((await makeDriver(c, null)).phone), file)).status).toBe(409);
  });

  it('refuses files that are not pictures, or are too big', async () => {
    const { s } = await setup();
    const send = (f: Buffer) => s.put(`/api/me/photos/${uuid()}`).field('takenAt', new Date().toISOString()).attach('file', f, 'odometer.jpg');
    expect((await send(Buffer.from('<svg onload=alert(1)>'))).status).toBe(400);
    expect((await send(Buffer.concat([jpeg(), Buffer.alloc(5 * 1024 * 1024)]))).status).toBe(413);
  });
});

describe('fraud flags', () => {
  it('marks unrecorded km, readings that go back, impossible speed and reused photos', async () => {
    const { s, admin, open, trip } = await setup();
    const { id } = await open();
    const file = jpeg('same picture');
    await uploadPhoto(s, { file });
    const t = (h: string, e: string, over: object) => trip(id, { tripTime: at(today, h), endTime: at(today, e), ...over });
    expect((await t('01:00', '01:30', { startKm: 10000, endKm: 10030 })).trip).toMatchObject({ flags: [], gapKm: 0, durationMin: 30 });
    expect((await t('02:00', '02:30', { startKm: 10045, endKm: 10060 })).trip).toMatchObject({ flags: ['unrecorded_km'], gapKm: 15 });
    expect((await t('03:00', '03:30', { startKm: 10050, endKm: 10070 })).trip).toMatchObject({ flags: ['reading_went_back'], gapKm: -10 });
    expect((await t('04:00', '04:30', { startKm: 10070, endKm: 10170 })).trip.flags).toEqual(['too_fast']);
    const last = await t('05:00', '05:30', { startKm: 10170, endKm: 10180, endPhotoId: await uploadPhoto(s, { file }) });
    expect(last.trip).toMatchObject({ flags: ['photo_reused'], endPhoto: { reused: true } });
    expect(last.res.body.log.flaggedTripCount).toBe(4);
    const count = async (path: string, flagged: boolean) => (await admin.get(`/api/admin/${path}?flagged=${flagged}`)).body.items.length;
    expect([await count('trips', true), await count('trips', false), await count('logs', true), await count('logs', false)]).toEqual([4, 1, 1, 0]);
  });
});

describe('trip times and working hours', () => {
  it('needs an end time that is not before the start', async () => {
    const { open, trip } = await setup();
    const { id } = await open();
    expect((await trip(id, { endTime: undefined })).res.body.error.fields.endTime).toBeDefined();
    expect((await trip(id, { tripTime: at(today, '09:00'), endTime: at(today, '08:00') })).res.body.error.fields.endTime).toBeDefined();
    expect((await trip(id, { tripTime: at(yesterday, '09:00'), endTime: at(today, '09:01') })).res.body.error.fields.endTime).toBeDefined();
  });

  it('counts the working day from the first trip to the submit', async () => {
    const { open, trip, submit, admin } = await setup();
    const { id, res } = await open(yesterday);
    expect(res.body.log).toMatchObject({ workStart: null, workEnd: null, workMin: null });
    await trip(id, { tripTime: at(yesterday, '08:00'), endTime: at(yesterday, '09:30'), startKm: 10000, endKm: 10040 });
    await trip(id, { tripTime: at(yesterday, '15:00'), endTime: at(yesterday, '16:00'), startKm: 10040, endKm: 10080 });
    const log = await submit(id, at(yesterday, '17:00'));
    expect(log).toMatchObject({ workStart: at(yesterday, '08:00'), workEnd: at(yesterday, '17:00'), workMin: 540, drivingMin: 150, lateSubmit: false });
    expect((await admin.get('/api/admin/reports/summary')).body.totals.drivingMin).toBe(150);
  });

  it('ends the working day with the last trip when the log is submitted the next day', async () => {
    const { open, trip, submit, admin } = await setup();
    const day = addDays(today, -2);
    const { id } = await open(day);
    const t = await trip(id, { tripTime: at(day, '08:00'), endTime: at(day, '16:00') });
    expect(await submit(id, at(yesterday, '07:00'))).toMatchObject({ workEnd: at(day, '16:00'), workMin: 480, lateSubmit: true });
    // Correcting the end time keeps the hours in step, and is audited
    await admin.patch(`/api/admin/trips/${t.id}`).send({ endTime: at(day, '15:00'), reason: 'typo' }).expect(200);
    expect((await admin.get(`/api/admin/logs/${id}`)).body.log.workMin).toBe(420);
    expect((await admin.patch(`/api/admin/trips/${t.id}`).send({ endTime: at(day, '07:00'), reason: 'x' })).status).toBe(400);
  });

  it('does not call a shift that ends after midnight late', async () => {
    const { open, trip, submit } = await setup();
    const day = addDays(today, -2);
    const { id } = await open(day);
    await trip(id, { tripTime: at(day, '22:00'), endTime: at(yesterday, '00:30') });
    expect(await submit(id, at(yesterday, '00:45'))).toMatchObject({ workMin: 165, lateSubmit: false });
  });
});

/** Reads the one sheet of an exported Excel file back into rows of text. */
function readXlsx(file: Buffer): string[][] {
  // Sizes come from the central directory: streamed zip entries do not have them in front
  let i = file.indexOf(Buffer.from('PK\x01\x02', 'latin1'));
  while (i >= 0) {
    const [size, nameLen, extra, comment, offset] = [file.readUInt32LE(i + 20), file.readUInt16LE(i + 28), file.readUInt16LE(i + 30), file.readUInt16LE(i + 32), file.readUInt32LE(i + 42)];
    if (file.toString('utf8', i + 46, i + 46 + nameLen) === 'xl/worksheets/sheet1.xml') {
      const start = offset + 30 + file.readUInt16LE(offset + 26) + file.readUInt16LE(offset + 28);
      const text = inflateRawSync(file.subarray(start, start + size)).toString();
      return [...text.matchAll(/<row>(.*?)<\/row>/gs)].map((r) => [...r[1].matchAll(/<c\/>|<c[^>]*>(.*?)<\/c>/gs)].map((c) => (c[1] ?? '').replace(/<[^>]+>/g, '')));
    }
    i += 46 + nameLen + extra + comment;
  }
  throw new Error('no sheet');
}

describe('exports', () => {
  it('gives the same trips and logs in CSV and Excel, filtered', async () => {
    const { admin, open, trip, submit } = await setup();
    const { id } = await open(yesterday);
    const t = await trip(id, { tripTime: at(yesterday, '08:00'), endTime: at(yesterday, '09:30'), purpose: '=1+1 <b> & co', startKm: 10010, endKm: 10040 });
    await submit(id, at(yesterday, '10:00'));
    await open(today);
    const get = async (path: string) => {
      const csv = parse((await admin.get(`/api/admin/${path}/export.csv?dateTo=${yesterday}`).expect(200)).text.replace(/^\uFEFF/, '')) as string[][];
      const res = await admin.get(`/api/admin/${path}/export.xlsx?dateTo=${yesterday}`).buffer(true).parse((r, cb) => {
        const parts: Buffer[] = [];
        r.on('data', (d: Buffer) => parts.push(d)).on('end', () => cb(null, Buffer.concat(parts)));
      });
      expect(res.status).toBe(200);
      expect(res.headers['content-disposition']).toContain('.xlsx');
      const xlsx = readXlsx(res.body);
      const row = (rows: string[][]) => Object.fromEntries(rows[0].map((h, i) => [h, rows[1][i]]));
      expect([csv.length, xlsx.length]).toEqual([2, 2]);
      return { csv: row(csv), xlsx: row(xlsx) };
    };
    const trips = await get('trips');
    expect(trips.csv).toMatchObject({ 'Start time': '08:00', 'End time': '09:30', Hours: '1.5', Purpose: "'=1+1 <b> & co", Flags: '10 km not recorded before this trip' });
    expect(trips.csv['Start photo']).toContain(`/api/admin/photos/${t.trip.startPhoto.id}`);
    expect(trips.xlsx).toEqual({ ...trips.csv, Purpose: '=1+1 &lt;b&gt; &amp; co' });
    const logs = await get('logs');
    expect(logs.csv).toMatchObject({ Client: 'MTN', 'Working hours': '2', 'Driving hours': '1.5', 'Distance km': '30', Flags: '1 flagged trip' });
    expect(logs.xlsx).toEqual(logs.csv);
  });
});

describe('deleting a client', () => {
  it('is refused for a client in use, and stays readable in the audit trail', async () => {
    const { c, admin, s } = await setup();
    const glo = await makeClient('GLO');
    const refused = await admin.delete(`/api/admin/clients/${c}`);
    expect(refused.status).toBe(409);
    expect(refused.body.error.message).toContain('1 active driver and 1 active vehicle. Deactivate them first');
    expect((await s.delete(`/api/admin/clients/${glo}`)).status).toBe(403);
    await admin.delete(`/api/admin/clients/${glo}`).expect(200);
    expect((await admin.delete(`/api/admin/clients/${glo}`)).status).toBe(404);
    expect((await admin.get('/api/admin/clients')).body.items.map((x: any) => x.name)).toEqual(['MTN']);
    expect((await admin.get('/api/admin/audit?action=client.deleted')).body.items[0].subject).toBe('GLO');
  });

  it('takes its deactivated drivers and vehicles with it, and nothing of another client', async () => {
    const { v, d, admin } = await setup();
    const glo = await makeClient('GLO');
    const { vehicle } = (await admin.post('/api/admin/vehicles').send({ plateNumber: 'GLO-111-AA', clientId: glo, tankCapacityL: 50, lastOdometerKm: null })).body;
    const driver = await makeDriver(glo, vehicle.id, { name: 'Glo Driver' });
    await loginAs(driver.phone);
    await admin.post(`/api/admin/vehicles/${vehicle.id}/deactivate`).expect(200);
    const refused = await admin.delete(`/api/admin/clients/${glo}`);
    expect([refused.status, refused.body.error.message]).toEqual([409, 'GLO cannot be deleted: it still has 1 active driver. Deactivate them first.']);
    await admin.post(`/api/admin/users/${driver.id}/deactivate`).expect(200);
    await admin.delete(`/api/admin/clients/${glo}`).expect(200);

    expect((await db('vehicles').select('id')).map((x) => x.id)).toEqual([v]);
    expect((await db('drivers').select('user_id')).map((x) => x.user_id)).toEqual([d.id]);
    expect(await db('users').where({ id: driver.id }).first()).toBeUndefined();
    const { items } = (await admin.get('/api/admin/audit')).body;
    expect(items.find((x: any) => x.action === 'vehicle.deactivated').subject).toBe('GLO-111-AA');
    expect(items.find((x: any) => x.action === 'user.deactivated').subject).toBe('Glo Driver');
    expect(items.find((x: any) => x.actorUserId === driver.id).actorName).toBe('Glo Driver');
  });

  it('is always refused when there are daily logs, even with everything deactivated', async () => {
    const { c, v, d, admin, open } = await setup();
    await open();
    await admin.post(`/api/admin/users/${d.id}/deactivate`).expect(200);
    await admin.post(`/api/admin/vehicles/${v}/deactivate`).expect(200);
    const refused = await admin.delete(`/api/admin/clients/${c}`);
    expect([refused.status, refused.body.error.message]).toEqual([409, 'MTN cannot be deleted: it has 1 daily log, and trip records are kept.']);
    // Moved to another client, the vehicle still carries that log
    const other = await makeClient('GLO');
    await db('vehicles').where({ id: v }).update({ client_id: other });
    expect((await admin.delete(`/api/admin/clients/${other}`)).status).toBe(409);
  });
});
