# MTN features: backend changes and what the frontend needs

From the meeting with MTN on 30 December 2026. MTN's first drivers start on **1 January 2027**.

The backend and the frontend for these features are each on the **`ayo`** branch of their repo. Neither works with the old version of the other, because photos and end times are now required. **Merge and deploy both together.**

| MTN asked for | Backend | Frontend |
| --- | --- | --- |
| Drivers cannot edit the admin's odometer reading | Done | Done |
| Snap the odometer on every trip, for admins to review | Done | Done |
| Start and end time per trip | Done | Done |
| Hours per trip and per day | Done | Done |
| Fraud flags | Done | Done |
| Export trips and daily logs as CSV or Excel | Done | Done |
| Delete a client made by mistake | Done | Done |
| MTN's own fuel readings | Waiting for MTN's list | Waiting |
| Demo slides for drivers and admins | n/a | After the screens are final |

## Before you start

1. `shared/src/index.ts` is the same file in both repos. Change it in both.
2. Run `npm install`, then `npm run migrate`. Migration `003_trip_photos_and_times` keeps all existing data.
3. Without S3 settings, photos are saved in `api/.photos` on your machine, so you can work without a bucket.

## 1. The driver's day

### Opening the day
`PUT /api/me/logs/:id`

- **Leave out `odometerStart`.** The server uses the vehicle's last recorded reading. Show it to the driver as text, not in an input.
- **The one exception:** if `defaults.suggestedOdometerStart` from `/me/today` is `null`, the vehicle has no reading yet. Ask the driver for it and send it.
- `startTankEighths` works as before.

### Start trip, then End trip

| Driver taps | Collect |
| --- | --- |
| **Start trip** | Time (automatic), photo of the odometer, reading typed by the driver, from, purpose |
| **End trip** | Time (automatic), photo of the odometer, reading typed by the driver, to, fuel bought, tank level |

- The server only receives **finished** trips. Between the two taps, keep the started trip on the phone (IndexedDB, like the outbox), so it survives closing the app.
- Do not let the driver submit the day while a trip is running.
- Leave the start reading **empty** and show the last reading beside it. If it is pre-filled, drivers will confirm it without looking, and unrecorded km will never show.

### Sending a photo
`PUT /api/me/photos/:id`, multipart form

| Field | Value |
| --- | --- |
| `:id` | A UUID made on the phone |
| `file` | JPEG, PNG or WebP, up to 5 MB |
| `takenAt` | ISO date and time |

Returns `{ photo: OdometerPhoto }`.

- **Shrink the photo first**, to about 1280 px wide as JPEG (roughly 200 KB). This matters on mobile data, and it also turns iPhone HEIC photos into JPEG.
- **Repeating it is safe.** The same id with the same file changes nothing. The same id with a different file gives `409`, so a retaken photo needs a new id.
- **Camera, not gallery:** `<input type="file" accept="image/*" capture="environment">` opens the camera, but some phones still offer the gallery. An in-app camera (`getUserMedia`) avoids that.

### Saving the trip
`PUT /api/me/logs/:id/trips/:tripId`

New required fields, next to the existing ones:

| Field | Notes |
| --- | --- |
| `tripTime` | Now means the **start** time |
| `endTime` | Not before `tripTime`, and at most 24 hours after it |
| `startPhotoId`, `endPhotoId` | Two different photos, already uploaded by this driver and not used on another trip |

### Without internet
- Photos wait on the phone and must be sent **before** the trip that uses them. If a photo is missing, the trip gets a `400`, which the outbox treats as a refusal and stops retrying.
- Store the photo as a `Blob` in IndexedDB, and add a `photo` change to the outbox with a lower `seq` than its trip.
- A photo change should block its log on failure, as other changes do. Its reply has no `log`, so `syncNow` must not expect one.
- `applyOp` and `recompute` in `ops.ts` need the new trip and log fields, for the overlay the driver sees while offline.

## 2. The admin's screens

### Trips and log details
Every trip now has:

| Field | Meaning |
| --- | --- |
| `endTime`, `durationMin` | `null` on older trips, and on paper trips without an end time |
| `startPhoto`, `endPhoto` | `{ id, takenAt, uploadedAt, reused }`, or `null` on older and paper trips |
| `gapKm` | Start reading minus the reading before it |
| `flags` | Why the trip needs a look (below) |

Show each picture with `<img src="/api/admin/photos/:id">`, beside the reading the driver typed. Drivers can see their own at `/api/me/photos/:id`.

| Flag | Meaning |
| --- | --- |
| `unrecorded_km` | The vehicle moved `gapKm` km between trips and nobody recorded it |
| `reading_went_back` | The start reading is lower than the one before it |
| `too_fast` | The average speed is above 120 km/h (`MAX_AVG_KMH`) |
| `photo_reused` | Exactly the same picture was sent before |

- The `flagged=true` filter covers all of these, on trips and on daily logs.
- **The server does not read the number in the photo.** An admin has to compare the two.
- `photo_reused` only catches an identical file, not a second photo of the same dashboard.

### Working hours
On each daily log:

| Field | Meaning |
| --- | --- |
| `drivingMin` | Minutes on trips. Also in the summary report |
| `workStart` | Start of the first trip |
| `workEnd` | When the driver submitted the log |
| `workMin` | The time between them. `null` while the log is open |
| `lateSubmit` | See below |
| `flaggedTripCount` | Number of trips with a flag |

If the log is submitted on a later day, and more than 2 hours after the last trip ended, the working day ends with the last trip instead and `lateSubmit` is true. This keeps a night at home from counting as work.

### Vehicles
- `presetOdometerKm` is the reading an admin set. Drivers never change it.
- `lastOdometerKm` is the latest reading, and moves forward as logs are submitted.
- The vehicle form still sends `lastOdometerKm`. Entering a new value there updates both.

### Exports
All four take the same filters as the lists:

- `GET /api/admin/trips/export.csv` and `/api/admin/trips/export.xlsx`
- `GET /api/admin/logs/export.csv` and `/api/admin/logs/export.xlsx`

The trip export has links to both photos, which open for a logged-in admin. In the trip CSV, the column `Time` is now `Start time`.

### Deleting a client
`DELETE /api/admin/clients/:id`

- Any admin can do it. The client's **deactivated** drivers and vehicles are deleted with it.
- It returns `409` with a message to show while any driver or vehicle is active, such as "MTN cannot be deleted: it still has 3 active drivers. Deactivate them first."
- It is always refused if there are daily logs, because trip records are kept.
- The audit trail gets a `client.deleted` entry with the names of everything deleted.
- This is how the test client GLO can be removed.

### Correcting a trip
`PATCH /api/admin/trips/:id` also accepts `endTime`. Photos cannot be changed by an admin.

### Paper trips
The CSV template has a new optional column, `end_time`. Paper trips need no photos.

## 3. Before deploying

**Set these on Railway first. The API will not start in production without them:**

| Variable | Value |
| --- | --- |
| `S3_BUCKET` | Bucket name |
| `AWS_REGION` | e.g. `eu-west-1` |
| `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY` | Keys of an IAM user that can only do `s3:PutObject` and `s3:GetObject` on this bucket |

- Keep **Block all public access** on. Photos are only served through the API, after a login check.
- No CORS settings are needed, because the browser never talks to S3 directly.

## 4. Still open

- **Fuel readings:** we need MTN's list of names, and how much of the tank each one means. Tank levels are stored as eighths today (`tank_eighths`, `TANK_LABELS`). If MTN's readings match eighths, only the labels change. If not, the column and `estimateFuelUsedL` change too.
- **How long to keep photos:** nothing deletes them yet. With two photos of about 200 KB per trip, 1,000 trips a day is about 0.4 GB a day.
- **Phone clocks:** trip times come from the phone. The server also stores when each photo arrived (`uploadedAt`), so an admin can compare them.
