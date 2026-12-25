import type { Request } from 'express';
import type { Db } from '../../db/knex.js';

export interface AuditInput {
  action: string;
  entityType: string;
  entityId?: string | number | null;
  before?: unknown;
  after?: unknown;
  /** Overrides the actor taken from req.auth (e.g. at login, before a session exists). */
  actorUserId?: number;
}

/** Writes one audit row. Pass the transaction so the audit commits or rolls back with the change. */
export async function audit(dbOrTrx: Db, req: Request | null, input: AuditInput) {
  await dbOrTrx('audit_log').insert({
    actor_user_id: input.actorUserId ?? req?.auth?.userId ?? null,
    action: input.action,
    entity_type: input.entityType,
    entity_id: input.entityId == null ? null : String(input.entityId),
    before: input.before === undefined ? null : JSON.stringify(input.before),
    after: input.after === undefined ? null : JSON.stringify(input.after),
    ip: req?.ip ?? null,
  });
}

/** Only the keys that changed, for compact before/after audit rows. */
export function diff(before: Record<string, unknown>, after: Record<string, unknown>) {
  const b: Record<string, unknown> = {};
  const a: Record<string, unknown> = {};
  for (const key of Object.keys(after)) {
    if (after[key] === undefined) continue;
    const prev = before[key] instanceof Date ? (before[key] as Date).toISOString() : before[key];
    const next = after[key] instanceof Date ? (after[key] as Date).toISOString() : after[key];
    if (prev !== next) {
      b[key] = prev;
      a[key] = next;
    }
  }
  return { before: b, after: a, changed: Object.keys(a).length > 0 };
}
