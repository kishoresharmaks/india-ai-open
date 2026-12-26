import cors from 'cors';
import express, { type Express } from 'express';
import helmet from 'helmet';
import type { AppConfig } from './config.js';
import { AppDatabase } from './db/database.js';
import { buildOpenApiSpec, renderLandingPageHtml, renderSwaggerUiHtml } from './docs/openapi.js';
import { errorHandler, notFoundHandler } from './errors.js';
import { createRateLimiter } from './middleware/rateLimit.js';
import { requestIdMiddleware } from './middleware/requestId.js';
import { createAuthRouter } from './routes/auth.routes.js';
import { createEvalRouter } from './routes/eval.routes.js';
import { createOpsRouter } from './routes/ops.routes.js';
import { createOrdersRouter } from './routes/orders.routes.js';
import { createPaymentsRouter } from './routes/payments.routes.js';
import { createRidersRouter } from './routes/riders.routes.js';
import { createSupportRouter } from './routes/support.routes.js';
import { AiSupportService } from './services/aiSupportService.js';
import { DispatchQueue } from './services/dispatchQueue.js';
import { DispatchService } from './services/dispatchService.js';
import { TrackingEventBus } from './services/eventBus.js';
import { LocationStore } from './services/locationStore.js';
import { PaymentService } from './services/paymentService.js';
import { hashPassword } from './utils/crypto.js';

export interface TomatoAppContext {
  app: Express;
  config: AppConfig;
  database: AppDatabase;
  locationStore: LocationStore;
  eventBus: TrackingEventBus;
  dispatchService: DispatchService;
  dispatchQueue: DispatchQueue;
  paymentService: PaymentService;
  supportService: AiSupportService;
  seedDemoAccounts: () => void;
  close: () => void;
}

export function createTomatoApp(config: AppConfig): TomatoAppContext {
  const database = new AppDatabase(config.databasePath);
  const eventBus = new TrackingEventBus();
  const locationStore = new LocationStore(database, config.riderOfflineSeconds);
  const dispatchService = new DispatchService(database, locationStore, eventBus, config);
  const dispatchQueue = new DispatchQueue(dispatchService, config);
  const paymentService = new PaymentService(
    database,
    eventBus,
    config.paymentWebhookSecret,
    config.webhookToleranceSeconds,
  );
  const supportService = new AiSupportService(database, locationStore);

  const app = express();
  app.set('trust proxy', 1);

  app.use(
    helmet({
      contentSecurityPolicy: false, // Allows Swagger UI CDN scripts/styles on /docs
    }),
  );
  app.use(cors());
  app.use(requestIdMiddleware);

  // Capture raw body bytes specifically for webhook HMAC-SHA256 signature verification
  app.use(
    express.json({
      limit: '1mb',
      verify: (req, _res, buf) => {
        (req as express.Request).rawBody = Buffer.from(buf);
      },
    }),
  );

  // Global sliding-window rate limiter (bonus feature), skipping health/docs/location ping hot path
  const globalLimiter = createRateLimiter({
    windowMs: config.rateLimitWindowMs,
    maxRequests: config.rateLimitMaxRequests,
    keyPrefix: 'api',
    skip: (req) =>
      req.path === '/health' ||
      req.path === '/ready' ||
      req.path === '/docs' ||
      req.path === '/openapi.json' ||
      req.path === '/ops/metrics' ||
      req.path === '/ops/surge' ||
      req.path.endsWith('/location') ||
      req.path.startsWith('/eval'),
  });
  app.use('/api', globalLimiter);

  // Health & readiness probes
  app.get('/health', (_req, res) => {
    res.json({ status: 'ok', service: 'tomato-live-backend', timestamp: new Date().toISOString() });
  });

  app.get('/ready', (_req, res) => {
    res.json({
      status: 'ready',
      database: 'connected',
      dispatch_queue: dispatchQueue.getMetrics(),
    });
  });

  // Landing page & OpenAPI docs
  app.get('/', (_req, res) => {
    res.type('html').send(renderLandingPageHtml());
  });
  app.get('/openapi.json', (_req, res) => {
    res.json(buildOpenApiSpec());
  });
  app.get('/docs', (_req, res) => {
    res.type('html').send(renderSwaggerUiHtml());
  });

  // API Routes
  app.use('/api/auth', createAuthRouter(database, config));
  app.use('/api/orders', createOrdersRouter(database, locationStore, eventBus, dispatchService, dispatchQueue, config));
  app.use('/api/riders', createRidersRouter(database, locationStore, eventBus, dispatchService, dispatchQueue, config));
  app.use('/api/payments', createPaymentsRouter(paymentService, config));
  app.use('/api/support', createSupportRouter(supportService, config));
  app.use('/api/ops', createOpsRouter(database, locationStore, dispatchService, dispatchQueue, supportService, config));
  app.use('/api/eval', createEvalRouter(database, locationStore, config));

  // Error handlers
  app.use(notFoundHandler);
  app.use(errorHandler);

  const seedDemoAccounts = () => {
    const now = Date.now();
    const demoUsers = [
      { id: 'adm_demo', email: 'admin@tomato.live', name: 'Ops Admin', role: 'admin', capacity: 0, lat: null, lng: null },
      { id: 'cus_demo', email: 'customer@tomato.live', name: 'Asha Customer', role: 'customer', capacity: 0, lat: null, lng: null },
      { id: 'rst_demo', email: 'restaurant@tomato.live', name: 'Spice Garden Kitchen', role: 'restaurant', capacity: 0, lat: 12.9716, lng: 77.5946 },
      { id: 'rid_demo', email: 'rider@tomato.live', name: 'Ravi Rider', role: 'rider', capacity: 2, lat: 12.9722, lng: 77.5952 },
    ];

    const insert = database.db.prepare(
      `INSERT OR IGNORE INTO users (id, email, password_hash, name, role, capacity, lat, lng, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    const pwHash = hashPassword('Tomato@123');
    for (const u of demoUsers) {
      insert.run(u.id, u.email, pwHash, u.name, u.role, u.capacity, u.lat, u.lng, now);
    }
    locationStore.updateLocation('rid_demo', 12.9722, 77.5952, { speed_kmh: 25, timestampMs: now });
  };

  return {
    app,
    config,
    database,
    locationStore,
    eventBus,
    dispatchService,
    dispatchQueue,
    paymentService,
    supportService,
    seedDemoAccounts,
    close: () => {
      dispatchQueue.stop();
      locationStore.close();
      database.close();
    },
  };
}
