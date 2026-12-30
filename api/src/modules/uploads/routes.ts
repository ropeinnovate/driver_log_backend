import { randomUUID } from 'node:crypto';
import { Router, type Request } from 'express';
import multer from 'multer';
import { parse } from 'csv-parse/sync';
import { stringify } from 'csv-stringify/sync';
import { z } from 'zod';
import { MAX_UPLOAD_ROWS, UPLOAD_COLUMNS, UPLOAD_TYPES, canUpload, type UploadBatch, type UploadType } from '@logbook/shared';
import { db, type Trx } from '../../db/knex.js';
import { badRequest, conflict, forbidden, notFound } from '../../lib/errors.js';
import { iso } from '../../lib/time.js';
import { logger } from '../../lib/logger.js';
import { audit } from '../audit/audit.js';
import { issueOneTimePassword } from '../auth/otp.js';
import { deliverOtp, runPool } from '../notifications/otp-delivery.js';
import { recomputeLog, bumpVehicleOdometer } from '../logs/service.js';
import { checkHeaders, validateRows, type PlannedRow, type RawRow } from './validate.js';

export const uploadsRouter = Router();

const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 5 * 1024 * 1024, files: 1 } });
const typeParam = z.enum(UPLOAD_TYPES);
const idParam = z.coerce.number().int().positive();
const PREVIEW_ROWS = 200;

const parseJson = (v: unknown) => (typeof v === 'string' ? JSON.parse(v) : v);

/** OTP delivery progress for a driver upload, worked out from message_deliveries. */
async function otpProgress(batchId: number, userIds: number[]) {
  if (!userIds.length) return undefined;
  const rows = await db('message_deliveries as m')
    .join('users as u', 'u.id', 'm.user_id')
    .where('m.upload_batch_id', batchId)
    .select('m.user_id', 'm.status', 'm.error', 'u.name', 'u.phone');
  const byUser = new Map<number, { sent: boolean; failed: string[]; name: string; phone: string }>();
  for (const r of rows) {
    const e = byUser.get(r.user_id) ?? { sent: false, failed: [] as string[], name: r.name, phone: r.phone };
    if (r.status === 'sent') e.sent = true;
    if (r.status === 'failed') e.failed.push(r.error ?? 'failed');
    byUser.set(r.user_id, e);
  }
  let sent = 0;
  const failures: { userId: number; name: string; phone: string; error: string }[] = [];
  for (const id of userIds) {
    const e = byUser.get(id);
    if (e?.sent) sent++;
    else if (e?.failed.length) failures.push({ userId: id, name: e.name, phone: e.phone, error: e.failed.join('; ') });
  }
  return { total: userIds.length, sent, failed: failures.length, pending: userIds.length - sent - failures.length, failures };
}

async function loadBatch(id: number): Promise<UploadBatch> {
  const b = await db('upload_batches').where({ id }).first();
  if (!b) throw notFound('Upload not found');
  const rows: RawRow[] = parseJson(b.rows);
  const result = parseJson(b.result) as any;
  const planned: PlannedRow[] | undefined = result?.planned;
  return {
    id: b.id,
    type: b.type,
    status: b.status,
    fileName: b.file_name,
    rowCount: b.row_count,
    errors: parseJson(b.errors),
    // Preview shows each row with the action that will be taken
    preview: rows.slice(0, PREVIEW_ROWS).map((r, i) => ({ _row: String(i + 1), _action: planned?.find((p) => p.row === i + 1)?.action ?? '', ...r })),
    createdAt: iso(b.created_at)!,
    committedAt: iso(b.committed_at),
    result: result?.committed
      ? { created: result.created, updated: result.updated, otp: b.type === 'drivers' ? await otpProgress(b.id, result.newUserIds ?? []) : undefined }
      : null,
  };
}

uploadsRouter.get('/uploads/templates/:type', (req, res) => {
  const type = typeParam.parse(String(req.params.type).replace(/\.csv$/, ''));
  const cols = UPLOAD_COLUMNS[type];
  const csv = stringify([cols.map((c) => c.name), cols.map((c) => c.example)]);
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename="${type}-template.csv"`);
  res.send(csv);
});

uploadsRouter.get('/uploads', async (_req, res) => {
  const rows = await db('upload_batches as b')
    .leftJoin('users as u', 'u.id', 'b.created_by')
    .orderBy('b.id', 'desc')
    .limit(50)
    .select('b.id', 'b.type', 'b.status', 'b.file_name', 'b.row_count', 'b.created_at', 'b.committed_at', 'u.name as created_by_name');
  res.json({
    items: rows.map((r: any) => ({
      id: r.id,
      type: r.type,
      status: r.status,
      fileName: r.file_name,
      rowCount: r.row_count,
      createdAt: iso(r.created_at),
      committedAt: iso(r.committed_at),
      createdByName: r.created_by_name,
    })),
  });
});

uploadsRouter.get('/uploads/:id', async (req, res) => {
  res.json({ batch: await loadBatch(idParam.parse(req.params.id)) });
});

/** Step 1: upload and validate. Nothing is saved except the batch itself. */
/** Clients, vehicles and drivers are uploaded by a super admin; any admin can upload paper logs. */
function assertMayUpload(req: Request, type: UploadType) {
  if (!canUpload(req.auth!.role, type)) throw forbidden('Only a super admin can upload clients, vehicles and drivers');
}

uploadsRouter.post('/uploads/:type', upload.single('file'), async (req, res) => {
  const type = typeParam.parse(req.params.type);
  assertMayUpload(req, type);
  if (!req.file) throw badRequest('Attach a CSV file in the "file" field');

  let records: string[][];
  try {
    records = parse(req.file.buffer, { bom: true, skip_empty_lines: true, trim: true, relax_column_count: true });
  } catch (err) {
    throw badRequest(`Could not read the CSV: ${(err as Error).message}`);
  }
  if (records.length < 2) throw badRequest('The file has no data rows');
  const headers = records[0].map((h) => h.trim().toLowerCase().replace(/\*$/, '').replace(/[\s-]+/g, '_'));
  const headerError = checkHeaders(type, headers);
  if (headerError) throw badRequest(headerError);
  const dataRows = records.slice(1).filter((r) => r.some((c) => c !== ''));
  if (dataRows.length > MAX_UPLOAD_ROWS) throw badRequest(`Too many rows (${dataRows.length}). The limit is ${MAX_UPLOAD_ROWS} per file.`);
  const rows: RawRow[] = dataRows.map((r) => Object.fromEntries(headers.map((h, i) => [h, (r[i] ?? '').trim()])));

  const { errors, planned } = await validateRows(type, db, rows);
  const [id] = await db('upload_batches').insert({
    type,
    status: errors.length ? 'invalid' : 'validated',
    file_name: req.file.originalname.slice(0, 255),
    row_count: rows.length,
    rows: JSON.stringify(rows),
    errors: JSON.stringify(errors),
    result: JSON.stringify({ planned: planned.map(({ row, action }) => ({ row, action })) }),
    created_by: req.auth!.userId,
  });
  res.status(201).json({ batch: await loadBatch(id) });
});

/** Step 2: commit. Re-validates against the current data inside one transaction: all rows are saved, or none. */
uploadsRouter.post('/uploads/:id/commit', async (req, res) => {
  const id = idParam.parse(req.params.id);
  const pending = await db('upload_batches').where({ id }).first('type');
  if (!pending) throw notFound('Upload not found');
  assertMayUpload(req, pending.type);
  const claimed = await db('upload_batches').where({ id, status: 'validated' }).update({ status: 'committing' });
  if (!claimed) {
    const b = await db('upload_batches').where({ id }).first('status');
    if (!b) throw notFound('Upload not found');
    throw conflict(b.status === 'committed' ? 'This upload was already saved' : `This upload cannot be saved (status: ${b.status})`);
  }
  const batch = await db('upload_batches').where({ id }).first();
  const type = batch.type as UploadType;
  const rows: RawRow[] = parseJson(batch.rows);

  let outcome: { created: number; updated: number; newUserIds: number[] } | null = null;
  try {
    outcome = await db.transaction(async (trx) => {
      const { errors, planned } = await validateRows(type, trx, rows);
      if (errors.length) {
        await trx('upload_batches').where({ id }).update({ status: 'invalid', errors: JSON.stringify(errors) });
        return null;
      }
      const result = await commitRows(trx, req, type, planned);
      await trx('upload_batches')
        .where({ id })
        .update({ status: 'committed', committed_at: new Date(), result: JSON.stringify({ committed: true, ...result, planned: planned.map(({ row, action }) => ({ row, action })) }) });
      await audit(trx, req, { action: `upload.${type}`, entityType: 'upload_batch', entityId: id, after: { rows: rows.length, created: result.created, updated: result.updated } });
      return result;
    });
  } catch (err) {
    await db('upload_batches').where({ id }).update({ status: 'validated' });
    throw err;
  }
  if (!outcome) {
    // The data changed since validation (e.g. someone assigned a vehicle); the batch now shows the new errors.
    await db('upload_batches').where({ id }).update({ status: 'invalid' });
    res.status(409).json({ batch: await loadBatch(id) });
    return;
  }
  if (outcome.newUserIds.length) void sendOtps(id, outcome.newUserIds);
  res.json({ batch: await loadBatch(id) });
});

/** Re-sends one-time passwords to new drivers from this upload whose delivery failed or never ran. */
uploadsRouter.post('/uploads/:id/resend-otps', async (req, res) => {
  const id = idParam.parse(req.params.id);
  const batch = await loadBatch(id);
  assertMayUpload(req, batch.type);
  const otp = batch.result?.otp;
  if (!otp) throw badRequest('This upload did not create any drivers');
  const result = parseJson((await db('upload_batches').where({ id }).first('result')).result) as any;
  const done = new Set<number>(
    (await db('message_deliveries').where({ upload_batch_id: id, status: 'sent' }).distinct('user_id')).map((r: any) => r.user_id),
  );
  const targets = (result.newUserIds as number[]).filter((u) => !done.has(u));
  await audit(db, req, { action: 'upload.resend_otps', entityType: 'upload_batch', entityId: id, after: { users: targets.length } });
  void sendOtps(id, targets);
  res.json({ queued: targets.length });
});

async function sendOtps(batchId: number, userIds: number[]) {
  try {
    await runPool(userIds, 5, async (userId) => {
      const user = await db('users').where({ id: userId, active: true }).first('id', 'name', 'phone', 'email');
      if (!user) return;
      const { otp, expiresAt } = await issueOneTimePassword(db, userId);
      await deliverOtp(user, otp, expiresAt, batchId);
    });
  } catch (err) {
    logger.error({ err, batchId }, 'OTP fan-out failed');
  }
}

async function commitRows(trx: Trx, req: Request, type: UploadType, planned: PlannedRow[]) {
  let created = 0;
  let updated = 0;
  const newUserIds: number[] = [];

  if (type === 'clients') {
    for (const p of planned.filter((p) => p.action === 'create')) {
      await trx('clients').insert({ name: p.data.name });
      created++;
    }
  }

  if (type === 'vehicles') {
    for (const p of planned) {
      const { id, ...data } = p.data;
      if (p.action === 'update') {
        await trx('vehicles').where({ id }).update(data);
        updated++;
      } else {
        await trx('vehicles').insert(data);
        created++;
      }
    }
  }

  if (type === 'drivers') {
    // Free every vehicle being reassigned first, so swaps within the file don't trip the one-vehicle rule.
    const updatingIds = planned.filter((p) => p.action === 'update').map((p) => p.data.userId);
    if (updatingIds.length) await trx('drivers').whereIn('user_id', updatingIds).update({ vehicle_id: null });
    for (const p of planned) {
      const d = p.data;
      if (p.action === 'update') {
        await trx('users').where({ id: d.userId }).update({ name: d.name, ...(d.email ? { email: d.email } : {}) });
        await trx('drivers').where({ user_id: d.userId }).update({ staff_id: d.staff_id ?? undefined, client_id: d.client_id, vehicle_id: d.vehicle_id });
        updated++;
      } else {
        const [userId] = await trx('users').insert({ name: d.name, phone: d.phone, email: d.email, role: 'driver', must_change_password: true });
        await trx('drivers').insert({ user_id: userId, staff_id: d.staff_id, client_id: d.client_id, vehicle_id: d.vehicle_id });
        newUserIds.push(userId);
        created++;
      }
    }
  }

  if (type === 'paper-trips') {
    for (const p of planned) {
      const { id, header, trips } = p.data;
      await trx('daily_logs').insert({
        id,
        ...header,
        status: 'submitted',
        source: 'paper',
        entered_by: req.auth!.userId,
        submitted_at: new Date(),
      });
      let seq = 0;
      for (const t of trips) {
        const { row: _row, ...trip } = t;
        await trx('trips').insert({
          id: randomUUID(),
          daily_log_id: id,
          seq: ++seq,
          driver_id: header.driver_id,
          vehicle_id: header.vehicle_id,
          client_id: header.client_id,
          log_date: header.log_date,
          ...trip,
          trip_time: new Date(trip.trip_time),
          end_time: trip.end_time ? new Date(trip.end_time) : null,
          confirmed_at: new Date(),
          synced_at: new Date(),
        });
      }
      await recomputeLog(trx, id);
      await bumpVehicleOdometer(trx, header.vehicle_id, id);
      created++;
    }
  }

  return { created, updated, newUserIds };
}
