import { createHash } from 'node:crypto';
import { pipeline } from 'node:stream/promises';
import type { Request, RequestHandler, Response } from 'express';
import multer from 'multer';
import { z } from 'zod';
import { MAX_PHOTO_BYTES, PHOTO_TYPES, type OdometerPhoto } from '@logbook/shared';
import { db } from '../../db/knex.js';
import { badRequest, conflict, notFound } from '../../lib/errors.js';
import { storage } from '../../lib/storage.js';
import { iso } from '../../lib/time.js';
import { parseBody } from '../../middleware/validate.js';

const photoId = z.string().uuid('Invalid id');
const photoBody = z.object({ takenAt: z.string().datetime({ offset: true }) });

export const receivePhoto: RequestHandler = multer({ storage: multer.memoryStorage(), limits: { fileSize: MAX_PHOTO_BYTES, files: 1 } }).single('file');

/** The type from the file's own first bytes, not the name or header the phone sent. */
function imageType(b: Buffer): (typeof PHOTO_TYPES)[number] | null {
  if (b.subarray(0, 3).equals(Buffer.from([0xff, 0xd8, 0xff]))) return 'image/jpeg';
  if (b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'image/png';
  if (b.toString('latin1', 0, 4) === 'RIFF' && b.toString('latin1', 8, 12) === 'WEBP') return 'image/webp';
  return null;
}

const mapPhoto = (r: any): OdometerPhoto => ({ id: r.id, takenAt: iso(r.taken_at)!, uploadedAt: iso(r.uploaded_at)!, reused: !!r.reused });

/** Saves an odometer photo. Safe to repeat: the phone makes the id, so a retry after a lost reply changes nothing. */
export async function savePhoto(req: Request, res: Response) {
  const id = photoId.parse(req.params.id);
  const driverId = req.auth!.userId;
  const { takenAt } = parseBody(photoBody, req);
  if (!req.file) throw badRequest('Attach the photo in the "file" field', { file: 'Required' });
  const type = imageType(req.file.buffer);
  if (!type) throw badRequest('The photo must be a JPEG, PNG or WebP picture', { file: 'Not a picture we can read' });
  const sha256 = createHash('sha256').update(req.file.buffer).digest('hex');

  const saved = () => db('odometer_photos').where({ id }).first();
  const isSame = (r: any) => r.driver_id === driverId && r.sha256 === sha256;
  let row = await saved();
  if (!row) {
    const now = new Date();
    const key = `odometer/${now.toISOString().slice(0, 7)}/${driverId}/${id}.${type.slice(6)}`;
    // The file first: a row must never point to a photo that is not there
    await storage.put(key, req.file.buffer, type);
    const reused = !!(await db('odometer_photos').where({ sha256 }).first('id'));
    await db('odometer_photos')
      .insert({ id, driver_id: driverId, storage_key: key, content_type: type, size_bytes: req.file.size, sha256, reused, taken_at: new Date(Math.min(Date.parse(takenAt), now.getTime())) })
      .onConflict('id')
      .ignore();
    row = await saved();
  }
  if (!isSame(row)) throw conflict('A different photo was already saved with this id');
  res.json({ photo: mapPhoto(row) });
}

/** Sends a photo's picture. With a driver id, only that driver's own photos exist. */
export async function sendPhoto(req: Request, res: Response, driverId?: number) {
  const id = photoId.parse(req.params.id);
  const row = await db('odometer_photos').where({ id, ...(driverId === undefined ? {} : { driver_id: driverId }) }).first();
  if (!row) throw notFound('Photo not found');
  const file = await storage.get(row.storage_key);
  res.setHeader('Content-Type', row.content_type);
  res.setHeader('Content-Length', row.size_bytes);
  res.setHeader('Content-Disposition', 'inline');
  await pipeline(file, res).catch((err) => {
    if (err?.code !== 'ERR_STREAM_PREMATURE_CLOSE') throw err; // the viewer closed the page
  });
}
