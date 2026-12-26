import { Router } from 'express';
import type { AppConfig } from '../config.js';
import type { AppDatabase } from '../db/database.js';
import { createAuthMiddleware, requireRole } from '../middleware/auth.js';
import type { AiSupportService } from '../services/aiSupportService.js';
import type { DispatchQueue } from '../services/dispatchQueue.js';
import type { DispatchService } from '../services/dispatchService.js';
import type { LocationStore } from '../services/locationStore.js';

export function createOpsRouter(
  database: AppDatabase,
  locationStore: LocationStore,
  dispatchService: DispatchService,
  dispatchQueue: DispatchQueue,
  supportService: AiSupportService,
  config: AppConfig,
): Router {
  const router = Router();
  const requireAuth = createAuthMiddleware(config.jwtSecret);

  router.get('/metrics', (_req, res) => {
    const orderStatusRows = database.db
      .prepare('SELECT status, COUNT(*) AS cnt FROM orders GROUP BY status')
      .all() as unknown as Array<{ status: string; cnt: number }>;

    const ordersByStatus: Record<string, number> = {};
    for (const row of orderStatusRows) {
      ordersByStatus[row.status] = row.cnt;
    }

    // Verify double-assignment invariant in real time
    const assignedActiveRow = database.db
      .prepare(`SELECT COUNT(*) AS cnt FROM orders WHERE assigned_rider_id IS NOT NULL`)
      .get() as unknown as { cnt: number };

    const acceptedOffersRow = database.db
      .prepare(`SELECT order_id, COUNT(*) AS cnt FROM dispatch_offers WHERE status = 'ACCEPTED' GROUP BY order_id HAVING cnt > 1`)
      .all() as unknown as Array<{ order_id: string; cnt: number }>;

    res.json({
      service: 'tomato-live-backend',
      timestamp: new Date().toISOString(),
      orders_by_status: ordersByStatus,
      total_assigned_orders: assignedActiveRow.cnt,
      double_assignment_violations: acceptedOffersRow.length,
      riders: {
        online_count: locationStore.getOnlineRiderCount(),
        total_location_pings: locationStore.getTotalPings(),
        offline_threshold_seconds: config.riderOfflineSeconds,
        write_behind: locationStore.getFlushMetrics(),
      },
      dispatch: {
        ...dispatchService.getMetrics(),
        offer_ttl_seconds: config.offerTtlSeconds,
        queue: dispatchQueue.getMetrics(),
      },
      surge: dispatchService.computeSurgeInfo(),
    });
  });

  router.get('/surge', (_req, res) => {
    res.json(dispatchService.computeSurgeInfo());
  });

  router.get('/delays', requireAuth, requireRole('admin', 'restaurant'), (_req, res) => {
    res.json(supportService.getOpsDelaySummary());
  });

  return router;
}
