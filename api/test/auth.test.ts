import { beforeEach, describe, expect, it } from 'vitest';
import { agent, db, lastOtp, loginAs, makeAdmin, makeClient, makeDriver, makeVehicle, resetDb, asJson } from './helpers.js';

describe('auth', () => {
  beforeEach(resetDb);

  it('logs in with a local-format phone number and returns the user', async () => {
    const c = await makeClient();
    const d = await makeDriver(c, await makeVehicle(c));
    const a = agent();
    const res = await a.post('/api/auth/login').send({ phone: d.local, password: 'Password1' });
    expect(res.status).toBe(200);
    expect(res.body.user.role).toBe('driver');
    expect(res.headers['set-cookie'][0]).toMatch(/HttpOnly/);
    expect((await a.get('/api/auth/me')).status).toBe(200);
  });

  it('lets admins, and only admins, log in with their email', async () => {
    const admin = await makeAdmin();
    await db('users').where({ id: admin.id }).update({ email: 'Boss@Example.com' });
    const ok = await agent().post('/api/auth/login').send({ phone: ' boss@example.COM ', password: 'Password1' });
    expect(ok.status).toBe(200);
    expect(ok.body.user.role).toBe('super_admin');
    expect((await agent().post('/api/auth/login').send({ phone: 'boss@example.com', password: 'wrong1234' })).status).toBe(401);

    const c = await makeClient();
    const d = await makeDriver(c, await makeVehicle(c));
    await db('users').where({ phone: d.phone }).update({ email: 'driver@example.com' });
    expect((await agent().post('/api/auth/login').send({ phone: 'driver@example.com', password: 'Password1' })).status).toBe(401);

    // Two admins sharing an email: neither can use it, the phone still works
    const other = await makeAdmin('admin');
    await db('users').where({ id: other.id }).update({ email: 'boss@example.com' });
    expect((await agent().post('/api/auth/login').send({ phone: 'boss@example.com', password: 'Password1' })).status).toBe(401);
    expect((await agent().post('/api/auth/login').send({ phone: admin.local, password: 'Password1' })).status).toBe(200);
  });

  it('rejects a wrong password with a generic message, and an unknown phone the same way', async () => {
    const c = await makeClient();
    const d = await makeDriver(c, null);
    const wrong = await agent().post('/api/auth/login').send({ phone: d.phone, password: 'nope' });
    const unknown = await agent().post('/api/auth/login').send({ phone: '08099999999', password: 'nope' });
    expect(wrong.status).toBe(401);
    expect(unknown.status).toBe(401);
    expect(wrong.body.error.message).toBe(unknown.body.error.message);
  });

  it('locks the account after 5 failures', async () => {
    const c = await makeClient();
    const d = await makeDriver(c, null);
    for (let i = 0; i < 5; i++) await agent().post('/api/auth/login').send({ phone: d.phone, password: 'bad' });
    const res = await agent().post('/api/auth/login').send({ phone: d.phone, password: 'Password1' });
    expect(res.status).toBe(423);
  });

  it('requires the CSRF header on state-changing requests', async () => {
    const { default: request } = await import('supertest');
    const { app } = await import('./helpers.js');
    const res = await request(app).post('/api/auth/login').send({ phone: '08000000000', password: 'x' });
    expect(res.status).toBe(403);
  });

  it('runs the full one-time password flow', async () => {
    const c = await makeClient();
    const d = await makeDriver(c, await makeVehicle(c));
    const admin = await loginAs((await makeAdmin()).phone);
    const driverSession = await loginAs(d.phone);

    // Reset: sends OTP, ends existing sessions, old password stops working
    const reset = await admin.post(`/api/admin/users/${d.id}/reset-password`).send({});
    expect(reset.status).toBe(200);
    expect(reset.body.delivered[0]).toMatchObject({ channel: 'sms', status: 'sent' });
    expect(reset.body.oneTimePassword).toBeUndefined();
    expect((await driverSession.get('/api/auth/me')).status).toBe(401);
    expect((await agent().post('/api/auth/login').send({ phone: d.phone, password: 'Password1' })).status).toBe(401);

    // OTP never stored in plain text
    const row = await db('users').where({ id: d.id }).first();
    const otp = lastOtp(d.phone);
    expect(row.otp_hash).not.toContain(otp);

    // OTP login (case-insensitive) gives a restricted session
    const a = agent();
    const login = await a.post('/api/auth/login').send({ phone: d.phone, password: otp.toLowerCase() });
    expect(login.status).toBe(200);
    expect(login.body.user.mustChangePassword).toBe(true);
    const blocked = await a.get('/api/me/today');
    expect(blocked.status).toBe(403);
    expect(blocked.body.error.code).toBe('password_change_required');

    // Set password without the current one
    const set = await a.post('/api/auth/password').send({ newPassword: 'NewPass123', confirmPassword: 'NewPass123' });
    expect(set.status).toBe(200);
    expect(set.body.user.mustChangePassword).toBe(false);
    expect((await a.get('/api/me/today')).status).toBe(200);

    // OTP no longer works; the new password does
    expect((await agent().post('/api/auth/login').send({ phone: d.phone, password: otp })).status).toBe(401);
    expect((await agent().post('/api/auth/login').send({ phone: d.phone, password: 'NewPass123' })).status).toBe(200);

    const actions = (await db('audit_log').where({ entity_id: String(d.id) }).pluck('action')) as string[];
    expect(actions).toEqual(expect.arrayContaining(['user.password_reset', 'auth.login_otp', 'auth.password_set']));
  });

  it('reveal=1 returns the OTP once and audits it', async () => {
    const c = await makeClient();
    const d = await makeDriver(c, null);
    const admin = await loginAs((await makeAdmin()).phone);
    const res = await admin.post(`/api/admin/users/${d.id}/reset-password?reveal=1`).send({});
    expect(res.body.oneTimePassword).toMatch(/^[A-Z0-9]{8}$/);
    const entry = await db('audit_log').where({ action: 'user.password_reset' }).first();
    expect(asJson(entry.after)).toEqual({ revealed: true });
  });

  it('voluntary change needs the current password and logs out other sessions', async () => {
    const c = await makeClient();
    const d = await makeDriver(c, null);
    const other = await loginAs(d.phone);
    const a = await loginAs(d.phone);
    expect((await a.post('/api/auth/password').send({ newPassword: 'Another123', confirmPassword: 'Another123' })).status).toBe(400);
    const ok = await a.post('/api/auth/password').send({ currentPassword: 'Password1', newPassword: 'Another123', confirmPassword: 'Another123' });
    expect(ok.status).toBe(200);
    expect((await a.get('/api/auth/me')).status).toBe(200);
    expect((await other.get('/api/auth/me')).status).toBe(401);
  });

  it('deactivated users cannot log in', async () => {
    const c = await makeClient();
    const d = await makeDriver(c, null);
    const admin = await loginAs((await makeAdmin()).phone);
    expect((await admin.post(`/api/admin/users/${d.id}/deactivate`).send({})).status).toBe(200);
    expect((await agent().post('/api/auth/login').send({ phone: d.phone, password: 'Password1' })).status).toBe(401);
  });
});
