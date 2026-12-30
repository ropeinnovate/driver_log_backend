import type { Knex } from 'knex';
import { hashPassword } from '../lib/crypto.js';

export const DEV_PASSWORD = 'Password1';

/** Development data: 1 admin, 1 client, 3 vehicles, 3 drivers. All passwords are DEV_PASSWORD. */
export async function seedDev(knex: Knex) {
  const hash = await hashPassword(DEV_PASSWORD);
  await knex.transaction(async (trx) => {
    const existing = await trx('users').where({ phone: '+2348000000001' }).first();
    if (existing) {
      console.log('Seed data already present, skipping.');
      return;
    }
    const [clientId] = await trx('clients').insert({ name: 'Demo Client' });
    const plates = ['LND-101-AA', 'LND-102-AA', 'LND-103-AA'];
    const vehicleIds: number[] = [];
    for (const [i, plate] of plates.entries()) {
      const [id] = await trx('vehicles').insert({ plate_number: plate, client_id: clientId, tank_capacity_l: 60, last_odometer_km: 40000 + i * 1000, preset_odometer_km: 40000 + i * 1000 });
      vehicleIds.push(id);
    }
    await trx('users').insert({ name: 'Sade Super Admin', phone: '+2348000000001', email: 'super@example.com', role: 'super_admin', password_hash: hash, must_change_password: false });
    await trx('users').insert({ name: 'Ada Admin', phone: '+2348000000002', email: 'admin@example.com', role: 'admin', password_hash: hash, must_change_password: false });
    const drivers = [
      { name: 'Bayo Driver', phone: '+2348000000011', staff: 'DRV-0001' },
      { name: 'Chika Driver', phone: '+2348000000012', staff: 'DRV-0002' },
      { name: 'Dayo Driver', phone: '+2348000000013', staff: 'DRV-0003' },
    ];
    for (const [i, d] of drivers.entries()) {
      const [userId] = await trx('users').insert({ name: d.name, phone: d.phone, role: 'driver', password_hash: hash, must_change_password: false });
      await trx('drivers').insert({ user_id: userId, staff_id: d.staff, client_id: clientId, vehicle_id: vehicleIds[i] });
    }
    console.log(`Seeded. Super admin 08000000001, admin 08000000002, drivers 08000000011-13, password ${DEV_PASSWORD}`);
  });
}
