# Driver logbook: project plan

*Response to the project brief of 24 Dec 2026 · Innovation*

## Summary

- **Live on Monday 28 Dec for a pilot group** of 20–50 drivers. Everyone else starts on the paper form.
- **All 1,000 drivers move over on Monday 4 Jan**, once login and message delivery have been proven in the pilot.
- **Paper logs** from 28 Dec to 3 Jan go in through a CSV upload, by Fri 8 Jan.
- **Offline use follows by Fri 15 Jan.**

The first build of the backend and both dashboards already exists. It includes several second-release items from the brief: the full filter set, summary reports, and upload preview with errors by row. What stands between us and Monday is testing, hosting, and the data and approvals listed under *What I need from others*.

## What is live when

| Date | Milestone |
| --- | --- |
| Thu 24 Dec | Backend, driver dashboard and admin dashboard built; automated tests written |
| Sat 26 Dec | Staging environment up; Outsourcing's driver and vehicle lists loaded and checked |
| Sun 27 Dec | Production up; pilot drivers created; one-time passwords sent; delivery checked |
| **Mon 28 Dec** | **Pilot starts.** Everyone else uses paper |
| 29–31 Dec | Fix pilot issues; send passwords to the remaining drivers in waves of about 200 |
| **Mon 4 Jan** | **All drivers on the app** |
| Fri 8 Jan | Paper logs from 28 Dec–3 Jan imported |
| **Fri 15 Jan** | **Second release:** offline use, admin form for typing in a paper log, load test at 5-year data volume |

### Release contents

**First release (pilot, 28 Dec)**
- Login with phone number and password; forced password change after a one-time password
- Admin password reset; one-time passwords by SMS and email, with the show-once fallback
- Bulk upload of clients, vehicles and drivers: CSV templates, preview, errors by row, duplicate checks, and a list of failed deliveries
- Trip recording with every field on the paper form: the three fuel fields, the tank gauge in eighths, and confirmation taps for each trip and for the day
- Driver history
- Admin trip list with all proposed filters, totals by driver, vehicle and period, and CSV export of exactly the filtered rows
- Audited admin corrections, and an audit trail
- Add, edit and deactivate single drivers and vehicles; reassign vehicles

**Second release (15 Jan)**
- **Offline use:** trips are saved on the phone and sync when the connection returns, with a "waiting to sync" indicator. Syncing cannot create duplicates; the backend already supports this.
- **Admin form** for entering a paper log by hand, in addition to the CSV upload
- **Load test** with 5 years of generated data (2M logs, about 8M trips) to confirm filters and exports stay fast

## Task breakdown and estimates

Estimates are hours for one developer.

| Area | Task | Estimate | Status |
| --- | --- | ---: | --- |
| Backend | Project setup, configuration, database schema and migrations | 4 | Done |
| Backend | Login, sessions, one-time passwords, lockout, forced change | 6 | Done |
| Backend | SMS (NigeriaBulkSMS) and email (ZeptoMail) delivery, reusing Flexr's integrations | 3 | Done |
| Backend | Driver logs and trips: rules, fuel estimate, totals, submit and lock | 6 | Done |
| Backend | Admin filters, trip list, streamed CSV export, summary reports | 5 | Done |
| Backend | Users, vehicles and clients; one-vehicle-one-driver rule; audit trail | 5 | Done |
| Backend | Bulk upload: templates, row validation, commit, background OTP sends, paper-log import | 6 | Done |
| Frontend | Theme (Flexr colours and font), layouts, login and password screens | 4 | Done |
| Frontend | Driver dashboard: today's log, trip entry, tank gauge, submit, history | 6 | Done |
| Frontend | Admin dashboard: reports, filters, export, log detail and corrections | 6 | Done |
| Frontend | Admin: drivers, vehicles, clients, admins, uploads, audit | 6 | Done |
| Testing | Automated API tests: access, passwords, rules, export, uploads | 5 | Written; running on staging data |
| Testing | Manual test on real phones (Android and iPhone, poor signal) | 4 | 26–27 Dec |
| Testing | Pilot support and fixes | 12 | 28–31 Dec |
| Deployment | Staging (Railway) | 2 | 26 Dec |
| Deployment | Production (AWS EC2 + RDS), domain, HTTPS, backups, restore test | 6 | 26–27 Dec |
| Second release | Offline use (phone storage, sync queue, app shell cached) | 24 | By 15 Jan |
| Second release | Admin paper-log entry form | 4 | By 15 Jan |
| Second release | Load test at 5-year volume and index tuning | 6 | By 15 Jan |
| | **Total** | **120** | |

**Offline adds about 3 days (24 hours)** to the estimate. The data design already allows for it: every log and trip gets its ID on the phone, and every save can be repeated safely.

## Data model

| Table | Main contents | Notes |
| --- | --- | --- |
| clients | name | Drivers and vehicles belong to a client, so new clients need no rebuild |
| users | name, phone (login), email, role, password hash, one-time password hash and expiry, must-change flag, active, lockout fields | Passwords are never stored or shown in plain text |
| drivers | user, staff ID, client, assigned vehicle, active | The database rejects one vehicle for two active drivers |
| vehicles | plate (normalised), client, tank capacity, last odometer, active | |
| daily_logs | driver, vehicle, client, date, odometer start, start tank, condition, remarks, status, source (app or paper), submitted time, calculated totals | One per driver per day; totals stored for fast reports |
| trips | log, time, from, to, purpose, start and end km, distance, fuel bought, fuel used, tank level, confirmed time, synced time | Driver, vehicle, client and date are copied onto each trip so every filter uses an index |
| audit_log | who, what, which record, before and after values, when, IP | Covers resets, corrections, uploads and logins |
| sessions, upload_batches, message_deliveries | | Delivery status only; never the password |

**Rules**
- End km below start km is rejected.
- A start km that does not match the last reading is flagged, not blocked.
- A submitted log is locked for the driver.
- Admin corrections need a reason and are audited.
- Fuel used = change in tank level × tank capacity + fuel bought.

**Size**
- 5 years is about 2M logs and 8M trips, roughly 5–8 GB with indexes.
- Lists use keyset pagination, and exports stream row by row, so speed does not drop as data grows.

## API outline

A full reference is in `docs/API.md`.

- **Auth:** log in, log out, current user, set password.
- **Driver** (own data only):
  - today's log with suggested values
  - open or update a log
  - add or update a trip, which is the confirmation tap
  - submit the day
  - history
- **Admin:**
  - trip list, CSV export and summary (all three share one filter definition)
  - logs, and corrections
  - drivers, vehicles, clients and admins
  - password reset
  - bulk uploads
  - audit trail

Access is checked on the server for every request, not only hidden in the interface.

## Hosting, backups and environments

- **Environments:**
  - Local
  - Staging on Railway, as with Flexr's test environment
  - Production on AWS, with the app on EC2 in Docker and MySQL 8 on RDS
- **Security:** HTTPS only, with secure login cookies.
- **Backups:**
  - RDS automatic daily backups with 35-day point-in-time restore
  - A nightly copy to S3, kept for 5 years to match log retention
  - One restore test before go-live
- **Running cost:** roughly $60–90 a month (EC2 t3.small, RDS db.t4g.small, S3 storage), plus SMS at about ₦7 a page. 1,000 first-login messages cost about ₦7,000; resets after that are occasional.

## Paper logs

- For any day drivers spend on paper, a clerk fills in the CSV template: one row per trip, with the driver's phone, date and plate.
- The upload checks every row, groups the rows into daily logs, and marks them as **paper**, so they can be filtered or excluded in reports.
- A log already in the app for that driver and date is never overwritten.
- From 15 Jan there is also an admin form for typing in a single paper log.

## Drivers without a smartphone (open question)

Until Outsourcing decides, the plan assumes these drivers **keep using the paper form, and an admin or clerk uploads their sheets weekly** through the paper-log upload. This needs no extra development, so the estimate does not change.

If Outsourcing instead wants:
- **a shared phone or tablet at the depot:** no extra build, but each driver must log out after use. Add 1 day for a quick switch-user screen.
- **supervisors entering logs for drivers:** that is a new role, which the brief rules out for now. About 2–3 days.

## Risks

| Risk | Impact | Mitigation |
| --- | --- | --- |
| SMS not delivered (do-not-disturb numbers, sender name not approved) | Drivers cannot log in the first time | Email as a second channel; a list of failed deliveries after each upload; admins can show a one-time password once and pass it on; pilot first |
| Driver and vehicle lists late or incomplete (especially tank capacity) | No accounts on Monday; fuel used cannot be estimated | Templates sent today; the upload reports exactly which rows are wrong |
| Weak signal at vehicles before offline ships (15 Jan) | Lost entries | Every save can be retried without duplicates; until offline, drivers can enter trips later the same day or the next day (up to 7 days back) |
| Holiday availability (Christmas, New Year) | Slower fixes and approvals | Pilot keeps numbers small; paper stays the fallback |
| Shared phones between drivers | Wrong driver on a log | Logout on the account page; raised with Outsourcing |
| Odometer and gauge errors by drivers | Wrong km and fuel figures | Mismatch flags shown to drivers and admins; audited admin corrections |

## What I need from others

| From | What | By |
| --- | --- | --- |
| Outsourcing | Driver list: name, phone, staff ID, client, plate | Sat 26 Dec |
| Outsourcing | Vehicle list: plate, client, **tank capacity in litres**, current odometer | Sat 26 Dec |
| Outsourcing | 20–50 pilot drivers and a contact person at the depot | Sat 26 Dec |
| Outsourcing | Answer on drivers without a smartphone | Before 4 Jan |
| Outsourcing | 2–3 admin names, phones and emails | Sat 26 Dec |
| IT | Subdomain (e.g. logbook.company.com) and DNS access | Sat 26 Dec |
| IT / Finance | Approval for AWS spend (EC2, RDS, S3) | Sat 26 Dec |
| IT | A separate SMS sender name on the NigeriaBulkSMS account, and a ZeptoMail Mail Agent for this app | Sat 26 Dec (sender names can take 1–2 working days, so email and the show-once fallback cover the gap) |
