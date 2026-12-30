/**
 * The API contract shared by the api and web packages.
 * Request bodies are validated with these schemas on the server, and the
 * web app uses the same schemas for its forms and the inferred types for
 * responses. Change a shape here and both sides fail to typecheck until
 * they agree.
 */
import { z } from 'zod';

// ---------------------------------------------------------------- primitives

export const ROLES = ['driver', 'admin', 'super_admin'] as const;
export type Role = (typeof ROLES)[number];
export const ADMIN_ROLES = ['admin', 'super_admin'] as const satisfies readonly Role[];
/** Admins and super admins both use the admin dashboard. */
export const isAdminRole = (role: Role | undefined | null) => role === 'admin' || role === 'super_admin';

export const LOG_STATUSES = ['open', 'submitted'] as const;
export type LogStatus = (typeof LOG_STATUSES)[number];

export const LOG_SOURCES = ['app', 'paper'] as const;
export type LogSource = (typeof LOG_SOURCES)[number];

/** Tank gauge positions: 0 = empty, 8 = full, in eighths. */
export const TANK_MIN = 0;
export const TANK_MAX = 8;
export const TANK_LABELS = ['E', '1/8', '1/4', '3/8', '1/2', '5/8', '3/4', '7/8', 'F'] as const;

export const MAX_KM = 9_999_999;
export const MAX_FUEL_L = 999.99;
/** How far back a driver may open or sync a log (covers time offline). */
export const MAX_BACKDATE_DAYS = 7;
/** Above this average speed over a trip, the trip is flagged: the km or the times are probably wrong. */
export const MAX_AVG_KMH = 120;
/** A log submitted on a later day, this long after its last trip ended, is late: the working day then ends with that trip. */
export const LATE_SUBMIT_HOURS = 2;
export const MAX_TRIP_HOURS = 24;
/** Shrink photos on the phone first (about 1280 px wide, JPEG); this is only the upper limit. */
export const MAX_PHOTO_BYTES = 5 * 1024 * 1024;
export const PHOTO_TYPES = ['image/jpeg', 'image/png', 'image/webp'] as const;
export const PASSWORD_MIN = 8;
export const OTP_TTL_HOURS = 72;

export const round2 = (n: number) => Math.round(n * 100) / 100;

/**
 * Fuel used on a trip, estimated from the gauge:
 * (tank before − tank after) in eighths × capacity, plus any fuel bought.
 * Never negative (a gauge read slightly high after refuelling would otherwise go below zero).
 * Used by the server for the stored figures and by the phone while offline.
 */
export function estimateFuelUsedL(prevTank: number, tank: number, capacityL: number, boughtL: number | null): number {
  return Math.max(0, round2(((prevTank - tank) / 8) * capacityL + (boughtL ?? 0)));
}

const uuid = z.string().uuid();
const isoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Use YYYY-MM-DD');
const isoDateTime = z.string().datetime({ offset: true });
const km = z.coerce.number().int('Whole kilometres only').min(0).max(MAX_KM);
const tank = z.coerce.number().int().min(TANK_MIN).max(TANK_MAX);
const fuelLitres = z.coerce.number().min(0).max(MAX_FUEL_L);
const shortText = (max: number) => z.string().trim().min(1, 'Required').max(max);
const optionalText = (max: number) =>
  z
    .string()
    .trim()
    .max(max)
    .optional()
    .nullable()
    .transform((v) => (v ? v : null));

/** Accepts 0803..., 803..., 234803..., +234803...; the server normalises to +234... */
export const phoneInput = z
  .string()
  .trim()
  .min(7, 'Enter a phone number')
  .max(20)
  .regex(/^\+?[0-9 ()-]+$/, 'Digits only');

export const passwordInput = z
  .string()
  .min(PASSWORD_MIN, `At least ${PASSWORD_MIN} characters`)
  .max(128)
  .refine((v) => /[A-Za-z]/.test(v) && /[0-9]/.test(v), 'Use letters and numbers');

// ---------------------------------------------------------------- auth

/** Drivers log in with their phone number; admins may use their email instead. */
export const loginRequest = z.object({
  phone: z.string().trim().min(3, 'Enter your phone number or email').max(190),
  password: z.string().min(1, 'Enter your password').max(128),
});
export type LoginRequest = z.infer<typeof loginRequest>;

/**
 * currentPassword is required for a voluntary change. It is not asked for
 * when the session came from a one-time password (forced change).
 */
export const setPasswordRequest = z
  .object({
    currentPassword: z.string().max(128).optional(),
    newPassword: passwordInput,
    confirmPassword: z.string(),
  })
  .refine((v) => v.newPassword === v.confirmPassword, {
    message: 'Passwords do not match',
    path: ['confirmPassword'],
  });
export type SetPasswordRequest = z.infer<typeof setPasswordRequest>;

export interface SessionUser {
  id: number;
  name: string;
  phone: string;
  email: string | null;
  role: Role;
  mustChangePassword: boolean;
  driver: null | {
    staffId: string | null;
    clientId: number;
    clientName: string;
    vehicleId: number | null;
    plateNumber: string | null;
  };
}

// ---------------------------------------------------------------- driver: logs and trips

export const logUpsert = z.object({
  logDate: isoDate,
  /**
   * Leave out: the server uses the vehicle's last recorded reading, which the driver sees but cannot edit.
   * Only needed when the vehicle has no reading at all (defaults.suggestedOdometerStart is null).
   */
  odometerStart: km.optional(),
  startTankEighths: tank,
  vehicleCondition: optionalText(500),
  remarks: optionalText(1000),
});
export type LogUpsert = z.infer<typeof logUpsert>;

/** Reasons a trip needs an admin's attention. */
export const TRIP_FLAGS = ['unrecorded_km', 'reading_went_back', 'too_fast', 'photo_reused'] as const;
export type TripFlag = (typeof TRIP_FLAGS)[number];

/** An odometer photo. The picture is at GET /me/photos/:id (the driver's own) or GET /admin/photos/:id. */
export interface OdometerPhoto {
  id: string;
  /** When it was taken, on the phone's clock. */
  takenAt: string;
  /** When it reached the server. */
  uploadedAt: string;
  /** The very same picture was sent before. */
  reused: boolean;
}

export const tripUpsert = z
  .object({
    /** Start time: when the driver tapped Start trip. */
    tripTime: isoDateTime,
    /** When the driver tapped End trip. */
    endTime: isoDateTime,
    /** Photos of the odometer, already sent with PUT /me/photos/:id. */
    startPhotoId: uuid,
    endPhotoId: uuid,
    fromLocation: shortText(150),
    toLocation: shortText(150),
    purpose: shortText(255),
    startKm: km,
    endKm: km,
    fuelBoughtL: fuelLitres.optional().nullable().transform((v) => (v ? v : null)),
    tankEighths: tank,
    /** When the driver tapped Confirm, on the phone's clock (may be earlier than sync). */
    confirmedAt: isoDateTime,
  })
  .refine((v) => v.endKm >= v.startKm, {
    message: 'End km cannot be lower than start km',
    path: ['endKm'],
  })
  .refine((v) => Date.parse(v.endTime) >= Date.parse(v.tripTime), { message: 'End time cannot be before the start time', path: ['endTime'] })
  .refine((v) => Date.parse(v.endTime) - Date.parse(v.tripTime) <= MAX_TRIP_HOURS * 3_600_000, { message: `A trip cannot be longer than ${MAX_TRIP_HOURS} hours`, path: ['endTime'] })
  .refine((v) => v.startPhotoId !== v.endPhotoId, { message: 'Take a new photo at the end of the trip', path: ['endPhotoId'] });
export type TripUpsert = z.infer<typeof tripUpsert>;

export const submitLogRequest = z.object({
  vehicleCondition: optionalText(500),
  remarks: optionalText(1000),
  confirmedAt: isoDateTime,
});
export type SubmitLogRequest = z.infer<typeof submitLogRequest>;

export interface Trip {
  id: string;
  dailyLogId: string;
  seq: number;
  /** Start time. */
  tripTime: string;
  /** Null for paper trips without one, and trips from before end times were recorded. */
  endTime: string | null;
  durationMin: number | null;
  fromLocation: string;
  toLocation: string;
  purpose: string;
  startKm: number;
  endKm: number;
  distanceKm: number;
  fuelBoughtL: number | null;
  fuelUsedL: number;
  tankEighths: number;
  startKmMismatch: boolean;
  /** Start km minus the reading before it. Above 0: km nobody recorded. Below 0: the reading went back. */
  gapKm: number;
  flags: TripFlag[];
  startPhoto: OdometerPhoto | null;
  endPhoto: OdometerPhoto | null;
  confirmedAt: string;
  syncedAt: string;
}

export interface DailyLog {
  id: string;
  driverId: number;
  driverName: string;
  vehicleId: number;
  plateNumber: string;
  clientId: number;
  logDate: string;
  odometerStart: number;
  startTankEighths: number;
  tankCapacityL: number;
  vehicleCondition: string | null;
  remarks: string | null;
  status: LogStatus;
  source: LogSource;
  odometerMismatch: boolean;
  totalKm: number;
  totalFuelBoughtL: number;
  totalFuelUsedL: number;
  tripCount: number;
  /** Minutes spent on trips. */
  drivingMin: number;
  /** The working day: from the first trip's start to the submit. Null while the log is open. */
  workStart: string | null;
  workEnd: string | null;
  workMin: number | null;
  /** Submitted late (e.g. the next morning), so the working day ends with the last trip instead. */
  lateSubmit: boolean;
  flaggedTripCount: number;
  submittedAt: string | null;
  createdAt: string;
  trips?: Trip[];
}

export interface TodayResponse {
  today: string;
  log: DailyLog | null;
  /** Earlier logs the driver opened but has not submitted yet. */
  otherOpenLogs: { id: string; logDate: string; tripCount: number }[];
  /** Values to pre-fill when opening a new log. */
  defaults: {
    vehicleId: number | null;
    plateNumber: string | null;
    tankCapacityL: number | null;
    suggestedOdometerStart: number | null;
    suggestedStartTank: number | null;
  };
}

export interface Page<T> {
  items: T[];
  nextCursor: string | null;
}

// ---------------------------------------------------------------- admin: filters and reports

/** Query-string list: "1,2,3" or repeated keys both work. */
const idList = z
  .union([z.string(), z.array(z.string())])
  .optional()
  .transform((v) => {
    if (v === undefined) return undefined;
    const parts = (Array.isArray(v) ? v : v.split(',')).map((s) => s.trim()).filter(Boolean);
    const ids = parts.map(Number).filter((n) => Number.isInteger(n) && n > 0);
    return ids.length ? ids : undefined;
  });
const optNum = z.preprocess((v) => (v === '' || v === undefined ? undefined : v), z.coerce.number().optional());
const optStr = z.preprocess((v) => (v === '' ? undefined : v), z.string().trim().max(150).optional());
const optDate = z.preprocess((v) => (v === '' ? undefined : v), isoDate.optional());

export const tripFilters = z.object({
  dateFrom: optDate,
  dateTo: optDate,
  driverIds: idList,
  vehicleIds: idList,
  clientId: optNum,
  from: optStr,
  to: optStr,
  purpose: optStr,
  distanceMin: optNum,
  distanceMax: optNum,
  fuelBoughtMin: optNum,
  fuelBoughtMax: optNum,
  fuelUsedMin: optNum,
  fuelUsedMax: optNum,
  tankMin: optNum,
  tankMax: optNum,
  status: z.preprocess((v) => (v === '' ? undefined : v), z.enum(LOG_STATUSES).optional()),
  source: z.preprocess((v) => (v === '' ? undefined : v), z.enum(LOG_SOURCES).optional()),
  flagged: z.preprocess((v) => (v === '' ? undefined : v), z.enum(['true', 'false']).optional()),
});
export type TripFilters = z.infer<typeof tripFilters>;

export const pageQuery = z.object({
  cursor: z.string().max(200).optional(),
  limit: z.coerce.number().int().min(1).max(200).default(50),
});

export const SUMMARY_GROUPS = ['driver', 'vehicle', 'day', 'week', 'month'] as const;
export type SummaryGroup = (typeof SUMMARY_GROUPS)[number];
export const summaryQuery = z.object({ groupBy: z.enum(SUMMARY_GROUPS).default('driver') });

export interface AdminTripRow extends Trip {
  logDate: string;
  driverId: number;
  driverName: string;
  staffId: string | null;
  vehicleId: number;
  plateNumber: string;
  clientId: number;
  clientName: string;
  logStatus: LogStatus;
  source: LogSource;
}

export interface SummaryRow {
  key: string;
  label: string;
  trips: number;
  logs: number;
  totalKm: number;
  fuelBoughtL: number;
  fuelUsedL: number;
  drivingMin: number;
}

export interface SummaryResponse {
  groupBy: SummaryGroup;
  rows: SummaryRow[];
  totals: Omit<SummaryRow, 'key' | 'label'>;
}

/** Admin correction of a trip. Every field optional; the change is audited. */
export const adminTripPatch = z
  .object({
    tripTime: isoDateTime,
    endTime: isoDateTime,
    fromLocation: shortText(150),
    toLocation: shortText(150),
    purpose: shortText(255),
    startKm: km,
    endKm: km,
    fuelBoughtL: fuelLitres.nullable(),
    tankEighths: tank,
    reason: shortText(255),
  })
  .partial()
  .required({ reason: true });
export type AdminTripPatch = z.infer<typeof adminTripPatch>;

export const adminLogPatch = z
  .object({
    odometerStart: km,
    startTankEighths: tank,
    vehicleCondition: optionalText(500),
    remarks: optionalText(1000),
    status: z.enum(LOG_STATUSES),
    reason: shortText(255),
  })
  .partial()
  .required({ reason: true });
export type AdminLogPatch = z.infer<typeof adminLogPatch>;

// ---------------------------------------------------------------- admin: setup data

export const clientInput = z.object({ name: shortText(120) });
export type ClientInput = z.infer<typeof clientInput>;

export const vehicleInput = z.object({
  plateNumber: shortText(20),
  clientId: z.coerce.number().int().positive(),
  tankCapacityL: z.coerce.number().positive().max(MAX_FUEL_L),
  lastOdometerKm: km.optional().nullable(),
});
export type VehicleInput = z.infer<typeof vehicleInput>;

export const driverInput = z.object({
  name: shortText(120),
  phone: phoneInput,
  email: z.string().trim().email().max(190).optional().nullable().or(z.literal('').transform(() => null)),
  staffId: optionalText(40),
  clientId: z.coerce.number().int().positive(),
  vehicleId: z.coerce.number().int().positive().nullable().optional(),
});
export type DriverInput = z.infer<typeof driverInput>;

export const adminInput = z.object({
  name: shortText(120),
  phone: phoneInput,
  email: z.string().trim().email().max(190).optional().nullable().or(z.literal('').transform(() => null)),
  /** Super admins can also bulk-upload drivers, vehicles and clients, and manage admins. */
  superAdmin: z.boolean().default(false),
});
export type AdminInput = z.infer<typeof adminInput>;

export const assignVehicleRequest = z.object({ vehicleId: z.coerce.number().int().positive().nullable() });

export const resetPasswordQuery = z.object({ reveal: z.enum(['0', '1']).optional() });

export interface ClientRow {
  id: number;
  name: string;
  driverCount: number;
  vehicleCount: number;
}

export interface VehicleRow {
  id: number;
  plateNumber: string;
  clientId: number;
  clientName: string;
  tankCapacityL: number;
  /** The latest reading: moves forward as logs are submitted. */
  lastOdometerKm: number | null;
  /** The reading an admin last set. Drivers never change it. */
  presetOdometerKm: number | null;
  active: boolean;
  driverId: number | null;
  driverName: string | null;
}

export interface UserRow {
  id: number;
  name: string;
  phone: string;
  email: string | null;
  role: Role;
  active: boolean;
  mustChangePassword: boolean;
  lockedUntil: string | null;
  lastLoginAt: string | null;
  staffId: string | null;
  clientId: number | null;
  clientName: string | null;
  vehicleId: number | null;
  plateNumber: string | null;
}

export interface ResetPasswordResponse {
  delivered: { channel: 'sms' | 'email'; status: 'sent' | 'failed'; error?: string }[];
  /** Present only when reveal=1 was asked for; shown once, never stored in plain text. */
  oneTimePassword?: string;
  expiresAt: string;
}

export interface AuditRow {
  id: number;
  actorUserId: number | null;
  actorName: string | null;
  action: string;
  entityType: string;
  entityId: string | null;
  before: unknown;
  after: unknown;
  ip: string | null;
  createdAt: string;
  /** Who or what the entry is about, in words: a person's name, a plate number or a client name. */
  subject: string | null;
  /** For daily logs and trips: the day of the log (YYYY-MM-DD). */
  subjectDate: string | null;
}

/** Names for the IDs inside before/after (client_id, vehicle_id, unassignedDriverId), so nothing is shown as a number. */
export interface AuditNames {
  users: Record<string, string>;
  vehicles: Record<string, string>;
  clients: Record<string, string>;
}

// ---------------------------------------------------------------- uploads

export const UPLOAD_TYPES = ['clients', 'vehicles', 'drivers', 'paper-trips'] as const;
/** Who may upload each type: the master data (clients, vehicles, drivers) is for super admins only. */
export const canUpload = (role: Role | undefined | null, type: (typeof UPLOAD_TYPES)[number]) =>
  role === 'super_admin' || (role === 'admin' && type === 'paper-trips');
export type UploadType = (typeof UPLOAD_TYPES)[number];

/** CSV column headers per upload type, in template order. Required columns are marked *. */
export const UPLOAD_COLUMNS: Record<UploadType, { name: string; required: boolean; example: string }[]> = {
  clients: [{ name: 'name', required: true, example: 'Acme Logistics' }],
  vehicles: [
    { name: 'plate_number', required: true, example: 'LND-123-AB' },
    { name: 'client', required: true, example: 'Acme Logistics' },
    { name: 'tank_capacity_l', required: true, example: '60' },
    { name: 'odometer_km', required: false, example: '45210' },
  ],
  drivers: [
    { name: 'name', required: true, example: 'Ade Bello' },
    { name: 'phone', required: true, example: '08031234567' },
    { name: 'email', required: false, example: 'ade@example.com' },
    { name: 'staff_id', required: false, example: 'DRV-0001' },
    { name: 'client', required: true, example: 'Acme Logistics' },
    { name: 'plate_number', required: true, example: 'LND-123-AB' },
  ],
  'paper-trips': [
    { name: 'driver_phone', required: true, example: '08031234567' },
    { name: 'date', required: true, example: '2026-12-28' },
    { name: 'plate_number', required: true, example: 'LND-123-AB' },
    { name: 'odometer_start', required: true, example: '45210' },
    { name: 'start_tank_eighths', required: true, example: '6' },
    { name: 'time', required: true, example: '08:30' },
    { name: 'end_time', required: false, example: '09:15' },
    { name: 'from', required: true, example: 'Ikeja' },
    { name: 'to', required: true, example: 'Lekki' },
    { name: 'purpose', required: true, example: 'Staff pickup' },
    { name: 'start_km', required: true, example: '45210' },
    { name: 'end_km', required: true, example: '45242' },
    { name: 'fuel_bought_l', required: false, example: '' },
    { name: 'tank_eighths', required: true, example: '5' },
    { name: 'vehicle_condition', required: false, example: 'Good' },
    { name: 'remarks', required: false, example: '' },
  ],
};

export const MAX_UPLOAD_ROWS = 5000;

export interface RowError {
  row: number; // 1-based data row, header excluded
  column?: string;
  message: string;
}

export type UploadStatus = 'validated' | 'invalid' | 'committing' | 'committed' | 'failed';

export interface UploadBatch {
  id: number;
  type: UploadType;
  status: UploadStatus;
  fileName: string;
  rowCount: number;
  errors: RowError[];
  preview: Record<string, string>[];
  createdAt: string;
  committedAt: string | null;
  result: null | {
    created: number;
    updated: number;
    otp?: { total: number; sent: number; failed: number; pending: number; failures: { userId: number; name: string; phone: string; error: string }[] };
  };
}

// ---------------------------------------------------------------- errors

export interface ApiError {
  error: {
    code: string;
    message: string;
    fields?: Record<string, string>;
  };
}
