import 'dotenv/config';

export interface AppConfig {
  port: number;
  host: string;
  nodeEnv: string;
  databasePath: string;
  jwtSecret: string;
  jwtExpiresIn: string;
  paymentWebhookSecret: string;
  webhookToleranceSeconds: number;
  enableEvalHooks: boolean;
  offerTtlSeconds: number;
  riderOfflineSeconds: number;
  initialSearchRadiusKm: number;
  maxSearchRadiusKm: number;
  dispatchSweepIntervalMs: number;
  dispatchWorkerConcurrency: number;
  batchPickupMaxKm: number;
  batchMaxDetourKm: number;
  rateLimitWindowMs: number;
  rateLimitMaxRequests: number;
  locationRateLimitMax: number;
  geminiApiKey?: string;
  openaiApiKey?: string;
  redisUrl?: string;
}

function parseBool(value: string | undefined, defaultValue: boolean): boolean {
  if (value === undefined || value === '') return defaultValue;
  return value.toLowerCase() === 'true' || value === '1';
}

function parseIntEnv(value: string | undefined, defaultValue: number): number {
  if (value === undefined || value === '') return defaultValue;
  const parsed = Number.parseInt(value, 10);
  return Number.isFinite(parsed) ? parsed : defaultValue;
}

function parseFloatEnv(value: string | undefined, defaultValue: number): number {
  if (value === undefined || value === '') return defaultValue;
  const parsed = Number.parseFloat(value);
  return Number.isFinite(parsed) ? parsed : defaultValue;
}

export function loadConfig(overrides: Partial<AppConfig> = {}): AppConfig {
  return {
    port: parseIntEnv(process.env.PORT, 4000),
    host: process.env.HOST || '0.0.0.0',
    nodeEnv: process.env.NODE_ENV || 'development',
    databasePath: process.env.DATABASE_PATH || './data/tomato-live.db',
    jwtSecret: process.env.JWT_SECRET || 'tomato-live-dev-secret-change-in-production',
    jwtExpiresIn: process.env.JWT_EXPIRES_IN || '24h',
    paymentWebhookSecret: process.env.PAYMENT_WEBHOOK_SECRET || 'whsec_aiopen_r2_test',
    webhookToleranceSeconds: parseIntEnv(process.env.WEBHOOK_TOLERANCE_SECONDS, 300),
    enableEvalHooks: parseBool(process.env.ENABLE_EVAL_HOOKS, true),
    offerTtlSeconds: parseIntEnv(process.env.OFFER_TTL_SECONDS, 30),
    riderOfflineSeconds: parseIntEnv(process.env.RIDER_OFFLINE_SECONDS, 60),
    initialSearchRadiusKm: parseFloatEnv(process.env.INITIAL_SEARCH_RADIUS_KM, 3),
    maxSearchRadiusKm: parseFloatEnv(process.env.MAX_SEARCH_RADIUS_KM, 25),
    dispatchSweepIntervalMs: parseIntEnv(process.env.DISPATCH_SWEEP_INTERVAL_MS, 500),
    dispatchWorkerConcurrency: parseIntEnv(process.env.DISPATCH_WORKER_CONCURRENCY, 8),
    batchPickupMaxKm: parseFloatEnv(process.env.BATCH_PICKUP_MAX_KM, 1.5),
    batchMaxDetourKm: parseFloatEnv(process.env.BATCH_MAX_DETOUR_KM, 2.5),
    rateLimitWindowMs: parseIntEnv(process.env.RATE_LIMIT_WINDOW_MS, 60_000),
    rateLimitMaxRequests: parseIntEnv(process.env.RATE_LIMIT_MAX_REQUESTS, 10000),
    locationRateLimitMax: parseIntEnv(process.env.LOCATION_RATE_LIMIT_MAX, 10000),
    geminiApiKey: process.env.GEMINI_API_KEY || undefined,
    openaiApiKey: process.env.OPENAI_API_KEY || undefined,
    redisUrl: process.env.REDIS_URL || undefined,
    ...overrides,
  };
}
