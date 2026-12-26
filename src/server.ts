import { createTomatoApp } from './app.js';
import { loadConfig } from './config.js';
import { logger } from './utils/logger.js';

const config = loadConfig();
const ctx = createTomatoApp(config);

// Seed convenient demo logins on first boot
ctx.seedDemoAccounts();

// Start async dispatch worker queue + 30s offer timeout sweeper
ctx.dispatchQueue.start();

const server = ctx.app.listen(config.port, config.host, () => {
  logger.info('server.started', {
    port: config.port,
    host: config.host,
    env: config.nodeEnv,
    docs_url: `http://localhost:${config.port}/docs`,
    eval_hooks_enabled: config.enableEvalHooks,
    offer_ttl_seconds: config.offerTtlSeconds,
    rider_offline_seconds: config.riderOfflineSeconds,
  });
});

function shutdown(signal: string): void {
  logger.info('server.shutdown', { signal });
  ctx.dispatchQueue.stop();
  ctx.locationStore.close();
  server.close(() => {
    ctx.database.close();
    process.exit(0);
  });
  setTimeout(() => process.exit(1), 5000).unref?.();
}

process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
