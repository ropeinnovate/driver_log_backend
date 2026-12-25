import { beforeEach, describe, expect, it } from 'vitest';
import { agent, loginAs, makeAdmin, makeClient, makeDriver, makeVehicle, resetDb, uuid } from './helpers.js';
import { todayLocal } from '../src/lib/time.js';
import { env } from '../src/config/env.js';

describe('access control on the API', () => {
  beforeEach(resetDb);

  it('rejects unauthenticated requests', async () => {
    expect((await agent().get('/api/me/today')).status).toBe(401);
    expect((await agent().get('/api/admin/trips')).status).toBe(401);
  });

  it('drivers get 403 on every admin route', async () => {
    const c = await makeClient();
    const d = await loginAs((await makeDriver(c, await makeVehicle(c))).phone);
    for (const url of ['/api/admin/trips', '/api/admin/trips/export.csv', '/api/admin/drivers', '/api/admin/audit', '/api/admin/uploads', '/api/admin/reports/summary']) {
      expect((await d.get(url)).status, url).toBe(403);
    }
    expect((await d.post('/api/admin/users/1/reset-password').send({})).status).toBe(403);
  });

  it('admins cannot use driver routes', async () => {
    const a = await loginAs((await makeAdmin()).phone);
    expect((await a.get('/api/me/today')).status).toBe(403);
  });

  it("a driver cannot see or change another driver's log", async () => {
    const c = await makeClient();
    const d1 = await makeDriver(c, await makeVehicle(c));
    const d2 = await makeDriver(c, await makeVehicle(c));
    const s1 = await loginAs(d1.phone);
    const s2 = await loginAs(d2.phone);
    const logId = uuid();
    await s1.put(`/api/me/logs/${logId}`).send({ logDate: todayLocal(), odometerStart: 10000, startTankEighths: 8 }).expect(200);
    expect((await s2.get(`/api/me/logs/${logId}`)).status).toBe(404);
    expect((await s2.put(`/api/me/logs/${logId}`).send({ logDate: todayLocal(), odometerStart: 1, startTankEighths: 1 })).status).toBe(404);
    expect((await s2.post(`/api/me/logs/${logId}/submit`).send({ confirmedAt: new Date().toISOString() })).status).toBe(404);
    const hist = await s2.get('/api/me/logs');
    expect(hist.body.items).toHaveLength(0);
  });

  it('only a super admin can upload clients, vehicles and drivers; any admin can upload paper logs', async () => {
    const admin = await loginAs((await makeAdmin('admin')).phone);
    const file = Buffer.from('name\nAcme\n');
    for (const type of ['clients', 'vehicles', 'drivers']) {
      const r = await admin.post(`/api/admin/uploads/${type}`).attach('file', file, 'x.csv');
      expect(r.status, type).toBe(403);
    }
    // Past the role check: refused only because the file is not a paper-log file
    expect((await admin.post('/api/admin/uploads/paper-trips').attach('file', file, 'x.csv')).status).toBe(400);

    // A super admin's validated driver upload cannot be saved or re-sent by an ordinary admin
    const c = await makeClient('Acme');
    await makeVehicle(c, { plate: 'SUP-001-AA' });
    const sup = await loginAs((await makeAdmin()).phone);
    const b = (await sup.post('/api/admin/uploads/drivers').attach('file', Buffer.from('name,phone,email,staff_id,client,plate_number\nNew Driver,08031239999,,,Acme,SUP-001-AA\n'), 'd.csv')).body.batch;
    expect(b.status).toBe('validated');
    expect((await admin.post(`/api/admin/uploads/${b.id}/commit`).send({})).status).toBe(403);
    expect((await sup.post(`/api/admin/uploads/${b.id}/commit`).send({})).status).toBe(200);
  });

  it('only a super admin can add admins or reset and deactivate them', async () => {
    const admin = await loginAs((await makeAdmin('admin')).phone);
    const other = await makeAdmin('admin');
    expect((await admin.post('/api/admin/admins').send({ name: 'New', phone: '08031230099' })).status).toBe(403);
    expect((await admin.post(`/api/admin/users/${other.id}/reset-password`).send({})).status).toBe(403);
    expect((await admin.post(`/api/admin/users/${other.id}/deactivate`).send({})).status).toBe(403);
    // Drivers are still managed by every admin
    const c = await makeClient();
    const d = await makeDriver(c, await makeVehicle(c));
    expect((await admin.post(`/api/admin/users/${d.id}/reset-password`).send({})).status).toBe(200);

    const sup = await loginAs((await makeAdmin()).phone);
    const r = await sup.post('/api/admin/admins').send({ name: 'Second Super', phone: '08031230098', superAdmin: true });
    expect(r.status).toBe(201);
    expect(r.body.user.role).toBe('super_admin');
    expect((await sup.post(`/api/admin/users/${other.id}/deactivate`).send({})).status).toBe(200);
    // Ordinary admins still see the admin list
    expect((await admin.get('/api/admin/admins')).body.items.map((u: any) => u.role)).toEqual(expect.arrayContaining(['admin', 'super_admin']));
  });

  it('marks every API response as not to be stored by browsers or proxies (Vercel forwards /api)', async () => {
    const c = await makeClient();
    const d = await loginAs((await makeDriver(c, await makeVehicle(c))).phone);
    for (const url of ['/api/auth/me', '/api/me/today', '/api/me/logs', '/api/health']) {
      expect((await d.get(url)).headers['cache-control'], url).toBe('no-store');
    }
    expect((await agent().get('/api/me/today')).headers['cache-control']).toBe('no-store'); // errors too
  });

  it('sends visitors of the bare API address to the web app', async () => {
    const res = await agent().get('/');
    expect(res.status).toBe(302);
    expect(res.headers.location).toBe(env.APP_URL);
    expect((await agent().get('/nope')).status).toBe(404);
  });
});
