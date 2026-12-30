# Deployment

## Environments

| Env | Where | Database | OTP delivery |
| --- | --- | --- | --- |
| Local | developer machine | installed MySQL 8 (or docker-compose) | console (printed in the log) |
| Pilot | web app on **Vercel**, API on **Railway**, on their own `*.vercel.app` / `*.up.railway.app` addresses | Railway MySQL | NigeriaBulkSMS + ZeptoMail (the accounts Flexr and the campaigner already use) |
| Later production | AWS EC2 (Docker) | RDS MySQL 8 | NigeriaBulkSMS + ZeptoMail |

## Pilot: Vercel (web) + Railway (API)

Browsers only ever talk to the Vercel address. Vercel forwards `/api/*` to Railway (`vercel.json`), so the session cookie stays first-party. Calling Railway straight from the browser would make it a third-party cookie, which Safari and newer Chrome block, and drivers could not stay logged in.

**Railway (API + MySQL)**, from `driver-logbook/`:

1. `railway login`, `railway init` (new project), `railway add --database mysql`, `railway add --service api`.
2. Variables on the api service:
   - `NODE_ENV=production`, `COOKIE_SECURE=true`, `MIGRATE_ON_BOOT=true`
   - `TRUST_PROXY=2`: requests pass through Vercel and then Railway's edge; this makes rate limits, lockout and the audit trail use the driver's real IP
   - `DB_HOST=${{MySQL.MYSQLHOST}}`, `DB_PORT=${{MySQL.MYSQLPORT}}`, `DB_USER=${{MySQL.MYSQLUSER}}`, `DB_PASSWORD=${{MySQL.MYSQLPASSWORD}}`, `DB_NAME=${{MySQL.MYSQLDATABASE}}`
   - `DB_SSL=true`, `DB_SSL_VERIFY=false`: encrypted over Railway's private network; its MySQL certificate is self-signed
   - `OTP_SECRET`: a random value (`openssl rand -hex 32`)
   - `APP_URL`: the Vercel address (it goes in one-time-password messages, and in the photo links in exports)
   - `S3_BUCKET`, `AWS_REGION`, `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY`: the private bucket for odometer photos. Give the key only `s3:PutObject` and `s3:GetObject` on that bucket, and keep "Block all public access" on. The API does not start without them
   - `SMS_PROVIDER=nigeriabulksms` with `NIGERIA_BULK_SMS_*`, and `EMAIL_PROVIDER=zeptomail` with `ZEPTOMAIL_TOKEN`, `ZEPTOMAIL_FROM_ADDRESS`, `ZEPTOMAIL_FROM_NAME=Driver Logbook`
3. `railway domain` for the API's public address.
4. Connect the api service to GitHub: `railway service source connect --repo ropeinnovate/driver_log_backend --branch main --service api`. From then on, every merge to `main` deploys; nothing is deployed from a laptop.
5. Service settings (Dockerfile build, start command, `/api/health` check) live in `.railway/railway.ts`. After changing that file, `npm ci` in the backend repo, then `railway config plan` to preview and `railway config apply` to put it on the service. Environment variables are not in the file: they stay in the Railway dashboard.

**Vercel (web app)**, from `driver-logbook/` (the repo root, so the build can use `shared/`):

1. The Railway address is set in `vercel.json` (`rewrites`); change it there if the API moves.
2. `vercel login`, then `vercel --prod`. Build settings come from `vercel.json`.
3. Set `APP_URL` on Railway to the Vercel address.

**First account:** a super admin, who then adds everyone else:
`railway ssh -- node dist/db/cli.js create-admin --name "Full Name" --phone 0803... --email name@example.com`
(`railway ssh` needs an SSH key registered with `railway ssh keys add`; remove it afterwards.)
It prints a one-time password; log in on the Vercel address with it and set a new password.

Super admins upload clients, vehicles and drivers, and manage admins. Ordinary admins do everything else, including uploading paper logs.

## Production setup (AWS)

1. **RDS MySQL 8.0:**
   - db.t4g.small with 50 GB gp3 is enough for 5 years: roughly 2M logs and 8M trips, about 5–8 GB with indexes.
   - Automated backups with 35-day point-in-time recovery, and deletion protection on.
   - Parameter group: `time_zone = +00:00`.
2. **EC2:**
   - t3.small with Docker, in the same VPC; its security group is the only one allowed into RDS on 3306.
3. **Configuration:**
   - Copy `api/.env.example` to `deploy/api.env` and set:
     - `NODE_ENV=production`, `COOKIE_SECURE=true`, `TRUST_PROXY=true`
     - `APP_URL=https://<subdomain>`
     - `OTP_SECRET`: a random value (`openssl rand -hex 32`). The API refuses to start in production without it. Changing it later invalidates every one-time password not yet used.
     - `DB_*` (with `DB_SSL=true` for RDS)
     - `SMS_PROVIDER=nigeriabulksms`, `EMAIL_PROVIDER=zeptomail`, and their credentials, using a **separate** sender ID and Mail Agent from Flexr.
4. **Build and start:**
   ```bash
   docker compose -f deploy/docker-compose.prod.yml build
   docker compose -f deploy/docker-compose.prod.yml run --rm api node dist/db/cli.js migrate
   docker compose -f deploy/docker-compose.prod.yml run --rm api node dist/db/cli.js create-admin --name "Full Name" --phone 0803... --email you@company.com
   docker compose -f deploy/docker-compose.prod.yml up -d
   ```
5. **TLS:** an ALB with an ACM certificate in front of port 80, or certbot on the host. The session cookie is `Secure`, so the site must be served over HTTPS.

## Backups

- RDS automated snapshots: daily, kept 35 days, with point-in-time restore.
- `deploy/backup.sh`: a nightly `mysqldump` to S3.
  - Enable bucket versioning and SSE.
  - Lifecycle: move to Glacier after 90 days and expire after 5 years + 30 days, to meet the 5-year retention.
- **Before go-live:** restore the latest dump into a scratch RDS instance and check the row counts once.

## Releases

1. Run `npm run typecheck && npm test` locally.
2. Deploy to staging.
3. Smoke test: log in as a pilot driver, add a trip, submit, export.
4. Deploy to production in a quiet window (after 20:00). Migrations are forward-only and run before the new containers start.

## Monitoring

- `/api/health` checks the database. Point the ALB health check and an uptime monitor at it.
- Logs are JSON (pino) on stdout. Ship them to CloudWatch with the awslogs Docker log driver.
