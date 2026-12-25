import type { SessionUser } from '@logbook/shared';
import type { Db } from '../../db/knex.js';
import { db } from '../../db/knex.js';

export async function getSessionUser(userId: number, conn: Db = db): Promise<SessionUser | null> {
  const row = await conn('users as u')
    .leftJoin('drivers as d', 'd.user_id', 'u.id')
    .leftJoin('clients as c', 'c.id', 'd.client_id')
    .leftJoin('vehicles as v', 'v.id', 'd.vehicle_id')
    .where('u.id', userId)
    .first(
      'u.id',
      'u.name',
      'u.phone',
      'u.email',
      'u.role',
      'u.must_change_password',
      'd.user_id as driver_user_id',
      'd.staff_id',
      'd.client_id',
      'c.name as client_name',
      'd.vehicle_id',
      'v.plate_number',
    );
  if (!row) return null;
  return {
    id: row.id,
    name: row.name,
    phone: row.phone,
    email: row.email,
    role: row.role,
    mustChangePassword: !!row.must_change_password,
    driver: row.driver_user_id
      ? { staffId: row.staff_id, clientId: row.client_id, clientName: row.client_name, vehicleId: row.vehicle_id, plateNumber: row.plate_number }
      : null,
  };
}
