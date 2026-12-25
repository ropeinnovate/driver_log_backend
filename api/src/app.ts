import path from 'node:path';
import express, { Router, type Express } from 'express';
import helmet from 'helmet';
import cookieParser from 'cookie-parser';
import pinoHttp from 'pino-http';
import { env } from './config/env.js';
import { db } from './db/knex.js';
import { logger } from './lib/logger.js';
import { errorHandler, notFoundHandler } from './middleware/errors.js';
import { loadSession, requireAuth, requireCsrfHeader, requireRole } from './middleware/auth.js';
import { authRouter } from './modules/auth/routes.js';
import { driverRouter } from './modules/driver/routes.js';
import { adminRouter } from './modules/admin/routes.js';
import { reportsRouter } from './modules/reports/routes.js';
import { uploadsRouter } from './modules/uploads/routes.js';

/**
 * Serves the built web app from the same process as the API, for checking a
 * production build locally (deployments use Vercel or nginx for the web app). Hashed build files are cached for a year; the page,
 * service worker and manifest are always re-checked, so phones pick up new versions.
 */
function serveWebApp(app: Express, dir: string) {
  app.use(
    express.static(dir, {
      index: false,
      setHeaders: (res, file) => {
        const rel = path.relative(dir, file).replace(/\\/g, '/');
        res.setHeader('Cache-Control', rel.startsWith('assets/') ? 'public, max-age=31536000, immutable' : 'no-cache');
      },
    }),
  );
  // Any other page (e.g. /today, /admin/drivers) is handled by the app's router
  app.use((req, res, next) => {
    if ((req.method !== 'GET' && req.method !== 'HEAD') || req.path.startsWith('/api/')) return next();
    res.setHeader('Cache-Control', 'no-cache');
    res.sendFile(path.join(dir, 'index.html'));
  });
}

export function createApp() {
  const app = express();
  app.disable('x-powered-by');
  if (env.TRUST_PROXY) app.set('trust proxy', env.TRUST_PROXY); // number of proxies in front (see env.ts)
  app.set('query parser', 'extended');

  app.use(helmet());
  app.use(pinoHttp({ logger, autoLogging: { ignore: (req) => req.url === '/api/health' } }));
  app.use(express.json({ limit: '200kb' }));
  app.use(cookieParser());

  const api = Router();
  // Every API response is personal or changes often: no browser, Vercel or other proxy may store it.
  api.use((_req, res, next) => {
    res.setHeader('Cache-Control', 'no-store');
    next();
  });
  api.get('/health', async (_req, res) => {
    await db.raw('SELECT 1');
    res.json({ ok: true });
  });
  api.use(requireCsrfHeader);
  api.use(loadSession);
  api.use('/auth', authRouter);
  api.use('/me', driverRouter);

  const admin = Router();
  admin.use(requireAuth(), requireRole('admin', 'super_admin'));
  admin.use(adminRouter);
  admin.use(reportsRouter);
  admin.use(uploadsRouter);
  api.use('/admin', admin);

  app.use('/api', api);
  if (env.WEB_DIST_DIR) serveWebApp(app, path.resolve(env.WEB_DIST_DIR));
  // API-only deploys (Railway): anyone opening the bare address is sent to the web app
  else app.get('/', (_req, res) => res.redirect(302, env.APP_URL));
  app.use(notFoundHandler);
  app.use(errorHandler);
  return app;
}
