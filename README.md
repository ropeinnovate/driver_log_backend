# Driver Logbook: backend (API)

Express 5 + TypeScript + MySQL 8 API for the Driver Logbook, which replaces the Outsourcing department's paper Driver Log Book. The web app is in [driver_log_frontend](https://github.com/ropeinnovate/driver_log_frontend).

- `api/`: the API (auth, drivers' logs and trips, admin reports, CSV export, bulk uploads, audit trail)
- `shared/`: request/response schemas and types used by both API and web app. **Keep it identical in both repos.**

## Run locally

Needs Node 20+ and MySQL 8. As MySQL root, create databases `driver_logbook` and `driver_logbook_test` and a user `logbook`/`logbook` with all privileges on both (or `docker compose up -d mysql`, port 3307).

```bash
npm install
cp api/.env.example api/.env   # adjust DB_* if needed
npm run migrate
npm run seed                   # demo data; password Password1
npm run dev                    # http://localhost:4000
npm test                       # recreates DB_NAME_TEST on every run
```

Demo logins: super admin `08000000001`, admin `08000000002`, drivers `08000000011`–`08000000013`.

Roles: **super admins** bulk-upload clients, vehicles and drivers and manage admins; **admins** do everything else (reports, exports, corrections, paper-log uploads); **drivers** record their own day.

## Deploy

Railway builds the `Dockerfile` (settings in `.railway/railway.ts`) and the API migrates the database at start-up. The web app on Vercel forwards `/api/*` here. Settings and steps: [docs/DEPLOY.md](docs/DEPLOY.md). API reference: [docs/API.md](docs/API.md).
