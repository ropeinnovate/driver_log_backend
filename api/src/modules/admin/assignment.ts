import type { Db } from '../../db/knex.js';
import { badRequest, conflict } from '../../lib/errors.js';

/**
 * Checks that a vehicle can go to a driver: it exists, is active, belongs to
 * the driver's client and has no other active driver. The database enforces
 * the last rule too (UNIQUE on drivers.active_vehicle_id); this gives a clear message.
 */
export async function assertVehicleAssignable(conn: Db, vehicleId: number, clientId: number, exceptDriverId?: number) {
  const vehicle = await conn('vehicles').where({ id: vehicleId }).first('id', 'plate_number', 'client_id', 'active');
  if (!vehicle) throw badRequest('Vehicle not found', { vehicleId: 'Vehicle not found' });
  if (!vehicle.active) throw badRequest(`${vehicle.plate_number} is deactivated`, { vehicleId: 'Vehicle is deactivated' });
  if (vehicle.client_id !== clientId)
    throw badRequest(`${vehicle.plate_number} belongs to a different client`, { vehicleId: 'Belongs to a different client' });
  const q = conn('drivers as d').join('users as u', 'u.id', 'd.user_id').where({ 'd.vehicle_id': vehicleId, 'd.active': true });
  if (exceptDriverId) q.whereNot('d.user_id', exceptDriverId);
  const holder = await q.first('u.name');
  if (holder) throw conflict(`${vehicle.plate_number} is already assigned to ${holder.name}`, { vehicleId: `Assigned to ${holder.name}` });
  return vehicle;
}
