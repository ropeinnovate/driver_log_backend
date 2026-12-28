import { beforeEach, describe, expect, it } from 'vitest';
import { db, loginAs, makeAdmin, makeClient, makeDriver, makeVehicle, resetDb } from './helpers.js';

describe('searching by plate', () => {
  beforeEach(resetDb);

  it('finds a plate typed with or without hyphens and spaces', async () => {
    const c = await makeClient();
    const v = await makeVehicle(c);
    const other = await makeVehicle(c);
    await db('vehicles').where({ id: v }).update({ plate_number: 'LND-101-AA' });
    await db('vehicles').where({ id: other }).update({ plate_number: 'KJA-202-BB' });
    await makeDriver(c, v);
    await makeDriver(c, other);
    const admin = await loginAs((await makeAdmin()).phone);
    for (const path of ['drivers', 'vehicles']) {
      const total = async (q: string) => (await admin.get(`/api/admin/${path}`).query({ q }).expect(200)).body.total;
      for (const q of ['LND-101', 'lnd101', 'lnd 101 aa', '101aa']) expect(await total(q), `${path}: ${q}`).toBe(1);
      expect(await total('lnd999'), `${path}: no match`).toBe(0);
      expect(await total('--'), `${path}: only symbols`).toBe(0);
    }
  });
});
