import { Router } from 'express';
import { z } from 'zod';
import type { AppConfig } from '../config.js';
import type { AppDatabase } from '../db/database.js';
import { AppError } from '../errors.js';
import { createAuthMiddleware, requireRole } from '../middleware/auth.js';
import { createRateLimiter } from '../middleware/rateLimit.js';
import { parseWithSchema } from '../middleware/validate.js';
import type { DispatchQueue } from '../services/dispatchQueue.js';
import type { DispatchService } from '../services/dispatchService.js';
import type { TrackingEventBus } from '../services/eventBus.js';
import type { LocationStore } from '../services/locationStore.js';
import type { OrderRecord, UserRecord } from '../types.js';
import { computeEta } from '../utils/geo.js';

const locationSchema = z.object({
  lat: z.number().min(-90).max(90),
  lng: z.number().min(-180).max(180),
  heading: z.number().min(0).max(360).optional(),
  speed_kmh: z.number().min(0).max(150).optional(),
  timestamp_ms: z.number().int().positive().optional(),
});

export function createRidersRouter(
  database: AppDatabase,
  locationStore: LocationStore,
  eventBus: TrackingEventBus,
  dispatchService: DispatchService,
  dispatchQueue: DispatchQueue,
  config: AppConfig,
): Router {
  const router = Router();
  const requireAuth = createAuthMiddleware(config.jwtSecret);
  const locationLimiter = createRateLimiter({
    windowMs: config.rateLimitWindowMs,
    maxRequests: config.locationRateLimitMax,
    keyPrefix: 'loc',
  });

  // POST /api/riders/:id/location (High-frequency ping every ~5s)
  router.post(
    '/:id/location',
    requireAuth,
    requireRole('rider', 'admin'),
    locationLimiter,
    (req, res, next) => {
      try {
        const riderId = req.params.id;
        if (req.user!.role !== 'admin' && req.user!.sub !== riderId) {
          throw new AppError(403, 'FORBIDDEN', 'Riders can only update their own location');
        }

        const rider = database.db
          .prepare(`SELECT id, capacity FROM users WHERE id = ? AND role = 'rider'`)
          .get(riderId) as unknown as Pick<UserRecord, 'id' | 'capacity'> | undefined;

        if (!rider) {
          throw new AppError(404, 'RIDER_NOT_FOUND', `Rider '${riderId}' not found`);
        }

        const body = parseWithSchema(locationSchema, req.body);
        const snapshot = locationStore.updateLocation(riderId, body.lat, body.lng, {
          heading: body.heading ?? null,
          speed_kmh: body.speed_kmh ?? null,
          timestampMs: body.timestamp_ms,
        });

        // Push realtime location + updated ETA to all orders currently assigned to this rider
        const activeOrders = database.db
          .prepare(
            `SELECT * FROM orders WHERE assigned_rider_id = ? AND status IN ('READY', 'PICKED_UP')`,
          )
          .all(riderId) as unknown as OrderRecord[];

        for (const order of activeOrders) {
          const eta = computeEta(
            order.status,
            { lat: order.pickup_lat, lng: order.pickup_lng },
            { lat: order.dropoff_lat, lng: order.dropoff_lng },
            snapshot,
          );
          eventBus.publish(order.id, {
            type: 'rider.location',
            data: {
              rider_id: riderId,
              lat: snapshot.lat,
              lng: snapshot.lng,
              heading: snapshot.heading,
              speed_kmh: snapshot.speed_kmh,
              online: snapshot.online,
              eta,
            },
          });
          if (eta) {
            eventBus.publish(order.id, {
              type: 'eta.updated',
              data: { eta },
            });
          }
        }

        res.json({
          rider_id: riderId,
          lat: snapshot.lat,
          lng: snapshot.lng,
          heading: snapshot.heading,
          speed_kmh: snapshot.speed_kmh,
          online: snapshot.online,
          updated_at: new Date(snapshot.updated_at).toISOString(),
        });
      } catch (err) {
        next(err);
      }
    },
  );

  // GET /api/riders/:id/location
  router.get('/:id/location', requireAuth, (req, res, next) => {
    try {
      const snapshot = locationStore.getLocation(req.params.id);
      if (!snapshot) {
        throw new AppError(404, 'LOCATION_NOT_FOUND', `No location recorded for rider '${req.params.id}'`);
      }
      res.json({
        ...snapshot,
        updated_at: new Date(snapshot.updated_at).toISOString(),
      });
    } catch (err) {
      next(err);
    }
  });

  // GET /api/riders/:id/offers (Exact test hook contract: { offers: [{ offer_id, order_id, ... }] })
  router.get('/:id/offers', requireAuth, requireRole('rider', 'admin'), (req, res, next) => {
    try {
      const riderId = req.params.id;
      if (req.user!.role !== 'admin' && req.user!.sub !== riderId) {
        throw new AppError(403, 'FORBIDDEN', 'Riders can only view their own offers');
      }

      const offers = dispatchService.getActiveOffersForRider(riderId);
      res.json({ offers });
    } catch (err) {
      next(err);
    }
  });

  // POST /api/riders/:id/offers/:offerId/accept
  router.post('/:id/offers/:offerId/accept', requireAuth, requireRole('rider', 'admin'), (req, res, next) => {
    try {
      const riderId = req.params.id;
      const offerId = req.params.offerId;
      if (req.user!.role !== 'admin' && req.user!.sub !== riderId) {
        throw new AppError(403, 'FORBIDDEN', 'Riders can only accept their own offers');
      }

      const result = dispatchService.acceptOffer(riderId, offerId);
      res.json(result);
    } catch (err) {
      next(err);
    }
  });

  // POST /api/riders/:id/offers/:offerId/reject
  router.post('/:id/offers/:offerId/reject', requireAuth, requireRole('rider', 'admin'), (req, res, next) => {
    try {
      const riderId = req.params.id;
      const offerId = req.params.offerId;
      if (req.user!.role !== 'admin' && req.user!.sub !== riderId) {
        throw new AppError(403, 'FORBIDDEN', 'Riders can only reject their own offers');
      }

      const result = dispatchService.rejectOffer(riderId, offerId);
      // Immediately enqueue order for the next nearest rider
      dispatchQueue.enqueue(result.order_id, 'offer_rejected');
      res.json(result);
    } catch (err) {
      next(err);
    }
  });

  return router;
}
