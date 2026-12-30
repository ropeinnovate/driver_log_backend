# API reference

All routes are under `/api`. Request and response shapes are the zod schemas and interfaces in [`shared/src/index.ts`](../shared/src/index.ts).

- **Auth:** a session cookie (`dl_session`, httpOnly, SameSite=Lax), set by login.
- **CSRF:** every non-GET request must send `X-Requested-With: logbook`.
- **Errors:** `{ "error": { "code", "message", "fields?" } }`.
  - `400`: validation (`fields` maps a field to its message)
  - `401`: not logged in
  - `403`: wrong role, or `password_change_required`
  - `404`: not found (including another driver's records)
  - `409`: conflict (submitted log, duplicate, vehicle already assigned)
  - `423`: account locked

## Auth

| Method | Path | Notes |
| --- | --- | --- |
| POST | `/auth/login` | `{ phone, password }`. The password may be the one-time password; that session can only set a password. |
| GET | `/auth/me` | Current user (`SessionUser`). |
| POST | `/auth/password` | `{ currentPassword?, newPassword, confirmPassword }`. `currentPassword` is not needed after an OTP login. Ends the user's other sessions. |
| POST | `/auth/logout` | |

## Driver (`role = driver`)

| Method | Path | Notes |
| --- | --- | --- |
| GET | `/me/today` | Today's log (or `null`) plus pre-fill values (`TodayResponse`), and any earlier open logs. |
| PUT | `/me/logs/:id` | Opens or updates the log header (`LogUpsert`). `:id` is a UUID generated on the phone. Leave out `odometerStart`, unless the vehicle has no reading yet. |
| PUT | `/me/photos/:id` | Odometer photo: multipart `file` and `takenAt`. `:id` is a UUID generated on the phone. Idempotent. |
| GET | `/me/photos/:id` | The driver's own photo (the picture itself). |
| PUT | `/me/logs/:id/trips/:tripId` | Adds or updates a trip (`TripUpsert`), with its start and end times and both photos already uploaded. Idempotent. |
| DELETE | `/me/logs/:id/trips/:tripId` | Only while the log is open. |
| POST | `/me/logs/:id/submit` | `{ vehicleCondition?, remarks?, confirmedAt }`. Locks the log; repeating it is harmless. |
| GET | `/me/logs?cursor=&limit=` | Own logs, newest first. |
| GET | `/me/logs/:id` | One log with its trips. |

Every write returns the full log: `{ log: DailyLog }`.

## Admin (`role = admin`): reports

Filter query parameters, shared by the trip list, summary and export:

- `dateFrom` and `dateTo` (`YYYY-MM-DD`)
- `driverIds` and `vehicleIds` (comma-separated)
- `clientId`
- `from`, `to` and `purpose` ("contains")
- `distanceMin`/`distanceMax`, `fuelBoughtMin`/`fuelBoughtMax`, `fuelUsedMin`/`fuelUsedMax`, `tankMin`/`tankMax` (0–8)
- `status` (`open` or `submitted`), `source` (`app` or `paper`), `flagged` (`true` or `false`)

| Method | Path | Notes |
| --- | --- | --- |
| GET | `/admin/trips?…&cursor=&limit=` | `Page<AdminTripRow>`, keyset pagination. |
| GET | `/admin/trips/export.csv?…` / `export.xlsx?…` | Streams the same rows as CSV or Excel. |
| GET | `/admin/logs/export.csv?…` / `export.xlsx?…` | Daily logs with working and driving hours. |
| GET | `/admin/photos/:id` | An odometer photo (the picture itself). |
| GET | `/admin/reports/summary?…&groupBy=driver\|vehicle\|day\|week\|month` | `SummaryResponse`. |
| GET | `/admin/logs?…` / `/admin/logs/:id` | Daily logs. |
| PATCH | `/admin/trips/:id` | `AdminTripPatch` (`reason` required). Audited with before and after values. |
| PATCH | `/admin/logs/:id` | `AdminLogPatch`; `status: "open"` reopens a log for the driver. Audited. |

## Admin: people and setup data

| Method | Path | Notes |
| --- | --- | --- |
| GET/POST/PATCH | `/admin/clients`, `/admin/clients/:id` | |
| DELETE | `/admin/clients/:id` | Also deletes its deactivated drivers and vehicles. `409` while any is active, or if there are daily logs. |
| GET/POST/PATCH | `/admin/vehicles`, `/admin/vehicles/:id` | `GET` filters: `q`, `clientId`, `active`, `unassigned`, `page`, `pageSize`. |
| POST | `/admin/vehicles/:id/deactivate` / `activate` | Deactivating unassigns its driver. |
| GET/POST/PATCH | `/admin/drivers`, `/admin/drivers/:id` | `POST` creates the driver and sends a one-time password (`?reveal=1` also returns it once). |
| PUT | `/admin/drivers/:id/vehicle` | `{ vehicleId \| null }` |
| GET/POST | `/admin/admins` | |
| GET | `/admin/users?q=&role=` | Search all users. |
| POST | `/admin/users/:id/deactivate` / `activate` | Past logs are kept. |
| POST | `/admin/users/:id/reset-password[?reveal=1]` | `ResetPasswordResponse`. |
| GET | `/admin/audit?action=&entityType=&entityId=&cursor=` | |

## Admin: uploads

| Method | Path | Notes |
| --- | --- | --- |
| GET | `/admin/uploads/templates/:type.csv` | `type` is `clients`, `vehicles`, `drivers` or `paper-trips`. |
| POST | `/admin/uploads/:type` | Multipart `file`. Validates every row; returns an `UploadBatch` with row errors and a preview. Saves nothing else. |
| POST | `/admin/uploads/:id/commit` | Re-validates against current data, then saves all rows in one transaction. A driver upload then sends OTPs in the background. |
| GET | `/admin/uploads/:id` | Status, plus OTP delivery progress and failures. |
| POST | `/admin/uploads/:id/resend-otps` | Re-sends to new drivers whose OTP failed or never went out. |
| GET | `/admin/uploads` | Recent batches. |
