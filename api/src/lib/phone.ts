import { parsePhoneNumberFromString } from 'libphonenumber-js';

/** Normalises a Nigerian (default) or international number to E.164, or returns null. */
export function normalisePhone(input: string): string | null {
  const cleaned = input.replace(/[\s()-]/g, '');
  const parsed = parsePhoneNumberFromString(cleaned, 'NG');
  if (!parsed || !parsed.isValid()) return null;
  return parsed.number; // +2348031234567
}

/** Plates are stored upper-case with single dashes, e.g. "lnd 123 ab" -> "LND-123-AB". */
export function normalisePlate(input: string): string {
  return input
    .trim()
    .toUpperCase()
    .replace(/[^A-Z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
}
