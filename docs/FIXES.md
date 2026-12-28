# Backend: fixes to review

Two bugs that affect odometer readings, one search bug, and one idea. Fixes 1 to 3 are now applied in the backend, with the tests below; item 4 still needs a decision.

| # | Item | Type | Status |
| --- | --- | --- | --- |
| 1 | A wrong odometer reading stays on the vehicle after an admin corrects it | Bug | Fixed (`api/test/odometer-fix.test.ts`) |
| 2 | The "Odometer mismatch" flag stays on after the cause is corrected | Bug | Fixed (same tests) |
| 3 | Searching for a plate without its hyphens finds nothing | Bug | Fixed (`api/test/plate-search.test.ts`) |
| 4 | Fuel figures that cannot be right are not flagged | Idea | Needs a decision |

The proposed fix for 1 and 2 changes two files and needs no migration, no API change and no frontend change. It was tested on a separate copy of `main` (`f079ee6`): 5 of the 8 new tests fail on the current code, and all 46 tests (38 existing, 8 new) pass with the fix.

The fix for 3 is separate and changes one file. Its test fails on the current code, and all 47 tests pass with both fixes in place.

## 1. A wrong odometer reading stays on the vehicle

**Example**
1. A driver types an end km of 99,999 instead of 10,050 and submits the log.
2. The vehicle's last odometer becomes 99,999.
3. An admin corrects the trip to 10,050. The vehicle still says 99,999.
4. The next day the app suggests 99,999 as the start reading. The driver types the real reading, and the log is flagged as a mismatch. This repeats every day.

The same happens if the admin reopens the log and the driver corrects it.

**Cause:** `bumpVehicleOdometer` in `api/src/modules/logs/service.ts` only ever moves the reading up. `vehicleLastReading` then takes the higher of the vehicle's reading and its latest trip, so the wrong number wins.

**Until it is fixed:** an admin can edit the vehicle on the Vehicles page and type the right odometer reading. Vehicles that already have a wrong reading will need this even after the fix.

**Proposed fix:** when an admin corrects or reopens a submitted log, and the vehicle's reading came from that log, set the vehicle to the reading of its latest submitted log.
- A reading an admin typed on the vehicle is left alone.
- Corrections upwards work as they do now.

## 2. The mismatch flag stays on after a correction

`odometer_mismatch` is only worked out when the driver saves the start of day. Two cases are left wrong:
- An admin corrects a log's odometer start, but that log stays flagged.
- An admin corrects yesterday's wrong end km, but today's log, which was right all along, stays flagged.

**Proposed fix:** after an admin correction, check the flag again on the vehicle's next log, and on the corrected log if its start changed.

## Limits of the proposed fix

- If the wrong log is the vehicle's only submitted log and it is reopened, the vehicle keeps the wrong reading, because there is no earlier log to go back to. Edit the vehicle by hand.
- The flag is not checked again on a vehicle's first log, for the same reason.
- "Previous" and "next" logs are found by date. If two drivers use one vehicle on the same day, their logs are not compared with each other.
- When a driver corrects a reopened log, the next log's flag is not checked again. Only admin corrections do that.

## 3. Searching for a plate without its hyphens finds nothing

**Example:** on the Drivers page, "lnd101" finds nothing, although LND-101-AA is in the list. "lnd-101" and "lnd 101" both work. The Vehicles page does the same.

**Cause:** in `api/src/modules/admin/routes.ts`, the search looks for `LND101` inside the saved plate `LND-101-AA`, so the hyphens get in the way.

**Proposed fix:** ignore hyphens on both sides when comparing. How plates are saved and shown does not change. A search with only symbols, such as "--", now finds nothing instead of everything.

## 4. Idea: flag fuel figures that cannot be right

**Example from testing:** the tank went from 5/8 to 7/8 on a 60 L vehicle (about 15 L more), but the driver entered only 3 L bought. The trip shows 0 L used for 300 km, and nobody is told.

**Why:** `estimateFuelUsedL` in `shared/src/index.ts` stops at 0. That is right for small gauge errors, but it also hides large ones, and they make the fuel totals and km per litre wrong.

**Possible approach:** in `recomputeLog`, flag a trip when the tank rises by more than the fuel bought plus an allowance. Show it to admins like the odometer mismatch, and include it in the "Flags" filter and the CSV export. This needs a new column on `trips`, and a new field in `shared/src/index.ts` in **both** repos.

**To decide**
- Do we want this at all, and before or after the pilot?
- How much allowance? One gauge step (1/8 of the tank, 7.5 L on a 60 L tank) seems a sensible start.
- Should the driver also see a warning before confirming the trip? I suggest yes, without blocking them.

## Code for 1 and 2

Save the first block as `fix.patch` in the repo root and run `git apply fix.patch`.

```diff
--- a/api/src/modules/logs/service.ts
+++ b/api/src/modules/logs/service.ts
@@ -77,3 +77,36 @@
     .where((q) => q.whereNull('last_odometer_km').orWhere('last_odometer_km', '<', reading))
     .update({ last_odometer_km: reading });
 }
+
+/** The reading a log leaves on the vehicle: its highest end km, or its odometer start if it has no trips. */
+export async function logReading(trx: Trx, logId: string): Promise<number> {
+  const trip = await trx('trips').where({ daily_log_id: logId }).max({ m: 'end_km' }).first();
+  const log = await trx('daily_logs').where({ id: logId }).first('odometer_start');
+  return Math.max(trip?.m ?? 0, log?.odometer_start ?? 0);
+}
+
+/**
+ * After an admin corrects or reopens a submitted log. `before` is the log's reading before the change.
+ * If the vehicle's reading came from this log and no longer holds, the vehicle takes the reading
+ * of its latest submitted log. A reading typed on the vehicle by an admin is left alone.
+ */
+export async function lowerVehicleOdometer(trx: Trx, vehicleId: number, logId: string, before: number) {
+  const log = await trx('daily_logs').where({ id: logId }).first('status');
+  if (log.status === 'submitted' && (await logReading(trx, logId)) >= before) return;
+  const vehicle = await trx('vehicles').where({ id: vehicleId }).forUpdate().first('last_odometer_km');
+  if (vehicle?.last_odometer_km !== before) return;
+  const latest = await trx('daily_logs').where({ vehicle_id: vehicleId, status: 'submitted' }).orderBy([{ column: 'log_date', order: 'desc' }, { column: 'submitted_at', order: 'desc' }]).first('id');
+  if (latest) await trx('vehicles').where({ id: vehicleId }).update({ last_odometer_km: await logReading(trx, latest.id) });
+}
+
+/** After an admin correction: checks the odometer mismatch again on the vehicle's next log, and on this one if its start changed. */
+export async function recheckMismatch(trx: Trx, vehicleId: number, logId: string, startChanged: boolean) {
+  const log = await trx('daily_logs').where({ id: logId }).first('id', 'log_date', 'odometer_start');
+  const next = await trx('daily_logs').where({ vehicle_id: vehicleId }).where('log_date', '>', log.log_date).orderBy('log_date').first('id', 'log_date', 'odometer_start');
+  for (const l of [startChanged ? log : null, next]) {
+    if (!l) continue;
+    const previous = await trx('daily_logs').where({ vehicle_id: vehicleId }).where('log_date', '<', l.log_date).orderBy('log_date', 'desc').first('id');
+    if (!previous) continue; // the vehicle's first log: nothing to compare with
+    await trx('daily_logs').where({ id: l.id }).update({ odometer_mismatch: (await logReading(trx, previous.id)) !== l.odometer_start });
+  }
+}
--- a/api/src/modules/reports/routes.ts
+++ b/api/src/modules/reports/routes.ts
@@ -19,7 +19,7 @@
 import { parseBody, parseQuery } from '../../middleware/validate.js';
 import { audit, diff } from '../audit/audit.js';
 import { mapLog, mapTrip, num } from '../logs/mappers.js';
-import { bumpVehicleOdometer, loadLog, recomputeLog } from '../logs/service.js';
+import { bumpVehicleOdometer, loadLog, logReading, lowerVehicleOdometer, recheckMismatch, recomputeLog } from '../logs/service.js';
 import { applyLogFilters, applyTripFilters } from './trip-filter.js';
 
 export const reportsRouter = Router();
@@ -306,10 +306,15 @@
       changes as Record<string, unknown>,
     );
     if (!d.changed) return;
+    const readingBefore = await logReading(trx, logId);
     await trx('trips').where({ id }).update(Object.fromEntries(Object.entries(changes).filter(([, v]) => v !== undefined)));
     await recomputeLog(trx, logId);
     const log = await trx('daily_logs').where({ id: logId }).first('vehicle_id', 'status');
-    if (log.status === 'submitted') await bumpVehicleOdometer(trx, log.vehicle_id, logId);
+    if (log.status === 'submitted') {
+      await bumpVehicleOdometer(trx, log.vehicle_id, logId);
+      await lowerVehicleOdometer(trx, log.vehicle_id, logId, readingBefore);
+    }
+    await recheckMismatch(trx, log.vehicle_id, logId, false);
     await audit(trx, req, { action: 'trip.corrected', entityType: 'trip', entityId: id, before: d.before, after: { ...d.after, reason: body.reason } });
   });
   res.json({ log: await loadLog(logId) });
@@ -333,9 +338,12 @@
     const update = Object.fromEntries(Object.entries(changes).filter(([, v]) => v !== undefined));
     if (body.status === 'submitted' && log.status !== 'submitted') update.submitted_at = new Date();
     if (body.status === 'open') update.submitted_at = null;
+    const readingBefore = await logReading(trx, id);
     await trx('daily_logs').where({ id }).update(update);
     await recomputeLog(trx, id);
     if ((body.status ?? log.status) === 'submitted') await bumpVehicleOdometer(trx, log.vehicle_id, id);
+    if (log.status === 'submitted') await lowerVehicleOdometer(trx, log.vehicle_id, id, readingBefore);
+    await recheckMismatch(trx, log.vehicle_id, id, body.odometerStart !== undefined && body.odometerStart !== log.odometer_start);
     await audit(trx, req, {
       action: body.status === 'open' && log.status === 'submitted' ? 'log.reopened' : 'log.corrected',
       entityType: 'daily_log',
```

<details>
<summary>Tests: save as <code>api/test/odometer-fix.test.ts</code></summary>

```ts
import { beforeEach, describe, expect, it } from 'vitest';
import { db, loginAs, makeAdmin, makeClient, makeDriver, makeVehicle, resetDb, tripBody, uuid } from './helpers.js';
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
    await s.put(`/api/me/logs/${logId}/trips/${tripId}`).send(tripBody({ startKm: start, endKm: end })).expect(200);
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
    await s.put(`/api/me/logs/${logId}/trips/${tripId}`).send(tripBody({ startKm: 10020, endKm: 10050 })).expect(200);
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
```

</details>

## Code for 3

Save the first block as `plate.patch` in the repo root and run `git apply plate.patch`. It does not depend on the patch above.

```diff
--- a/api/src/modules/admin/routes.ts
+++ b/api/src/modules/admin/routes.ts
@@ -1,3 +1,4 @@
+import type { Knex } from 'knex';
 import { Router, type Request, type Response } from 'express';
 import { z } from 'zod';
 import {
@@ -38,6 +39,12 @@
   pageSize: z.coerce.number().int().min(1).max(2000).default(50),
 });
 const like = (s: string) => `%${s.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
+
+/** Matches a plate typed with or without its hyphens: "lnd101" finds LND-101-AA. */
+const orPlateLike = (w: Knex.QueryBuilder, q: string) => {
+  const plate = normalisePlate(q).replaceAll('-', '');
+  if (plate) w.orWhereRaw("REPLACE(v.plate_number, '-', '') LIKE ?", [like(plate)]);
+};
 
 function requirePhone(input: string) {
   const phone = normalisePhone(input);
@@ -133,7 +140,7 @@
 adminRouter.get('/vehicles', async (req, res) => {
   const f = parseQuery(listQuery.extend({ unassigned: z.enum(['true', 'false']).optional() }), req);
   const q = vehicleSelect();
-  if (f.q) q.where((w) => w.whereRaw('v.plate_number LIKE ?', [like(normalisePlate(f.q!))]).orWhereRaw('u.name LIKE ?', [like(f.q!)]));
+  if (f.q) q.where((w) => orPlateLike(w.whereRaw('u.name LIKE ?', [like(f.q!)]), f.q!));
   if (f.clientId) q.where('v.client_id', f.clientId);
   if (f.active !== 'all') q.where('v.active', f.active === 'true');
   if (f.unassigned === 'true') q.whereNull('d.user_id');
@@ -243,7 +250,8 @@
   if (f.q) {
     const digits = f.q.replace(/\D/g, '');
     q.where((w) => {
-      w.whereRaw('u.name LIKE ?', [like(f.q!)]).orWhereRaw('d.staff_id LIKE ?', [like(f.q!)]).orWhereRaw('v.plate_number LIKE ?', [like(normalisePlate(f.q!))]);
+      w.whereRaw('u.name LIKE ?', [like(f.q!)]).orWhereRaw('d.staff_id LIKE ?', [like(f.q!)]);
+      orPlateLike(w, f.q!);
       if (digits.length >= 4) w.orWhereRaw('u.phone LIKE ?', [like(digits.replace(/^0/, ''))]);
     });
   }
```

<details>
<summary>Test: save as <code>api/test/plate-search.test.ts</code></summary>

```ts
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
```

</details>
