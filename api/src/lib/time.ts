import { env } from '../config/env.js';

/** YYYY-MM-DD for "now" in the app's timezone (Africa/Lagos by default). */
export function todayLocal(now = new Date()): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone: env.APP_TIMEZONE, year: 'numeric', month: '2-digit', day: '2-digit' }).format(now);
}

export function addDays(isoDate: string, days: number): string {
  const d = new Date(`${isoDate}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

/** JS Date for a MySQL DATETIME column (UTC). */
export function toDbDate(iso: string | Date): Date {
  return iso instanceof Date ? iso : new Date(iso);
}

export function iso(d: Date | string | null | undefined): string | null {
  if (!d) return null;
  return (d instanceof Date ? d : new Date(d)).toISOString();
}

/** Combines a local date and HH:MM in the app timezone into a UTC Date. Lagos has no DST (UTC+1). */
export function localDateTimeToUtc(date: string, hhmm: string): Date {
  const offset = tzOffsetMinutes(new Date(`${date}T12:00:00Z`));
  const [h, m] = hhmm.split(':').map(Number);
  const utc = Date.UTC(+date.slice(0, 4), +date.slice(5, 7) - 1, +date.slice(8, 10), h, m) - offset * 60_000;
  return new Date(utc);
}

function tzOffsetMinutes(at: Date): number {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: env.APP_TIMEZONE,
    hourCycle: 'h23',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
  }).formatToParts(at);
  const get = (t: string) => Number(parts.find((p) => p.type === t)?.value);
  const asUtc = Date.UTC(get('year'), get('month') - 1, get('day'), get('hour'), get('minute'));
  return Math.round((asUtc - at.getTime()) / 60_000);
}
