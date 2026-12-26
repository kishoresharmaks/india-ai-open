import { Router } from 'express';
import { z } from 'zod';
import type { AppConfig } from '../config.js';
import type { AppDatabase } from '../db/database.js';
import { AppError } from '../errors.js';
import { createAuthMiddleware, requireRole } from '../middleware/auth.js';
import { parseWithSchema } from '../middleware/validate.js';
import type { DispatchQueue } from '../services/dispatchQueue.js';
import type { DispatchService } from '../services/dispatchService.js';
import type { TrackingEventBus } from '../services/eventBus.js';
import type { LocationStore } from '../services/locationStore.js';
import { formatOrderResponse, validateTransitionPermission } from '../services/orderStateMachine.js';
import type { OrderRecord, OrderStatus, UserRecord } from '../types.js';
import { newId, sha256Hex } from '../utils/crypto.js';

const coordsSchema = z.object({
  lat: z.number().min(-90).max(90),
  lng: z.number().min(-180).max(180),
});

const itemSchema = z.object({
  name: z.string().min(1).max(120),
  quantity: z.number().int().min(1).max(50),
  unit_price: z.number().positive().max(100_000),
});

const createOrderSchema = z.object({
  restaurant_id: z.string().min(1),
  items: z.array(itemSchema).min(1).max(50).optional(),
  total: z.number().positive().max(1_000_000).optional(),
  pickup: coordsSchema.optional(),
  dropoff: coordsSchema.optional(),
  notes: z.string().max(500).optional(),
});

const updateStatusSchema = z.object({
  status: z.enum(['PLACED', 'ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED', 'CANCELLED']),
  reason: z.string().max(300).optional(),
});

function canAccessOrder(order: OrderRecord, userId: string, role: string): boolean {
  if (role === 'admin') return true;
  if (order.customer_id === userId) return true;
  if (order.restaurant_id === userId) return true;
  if (order.assigned_rider_id === userId) return true;
  return false;
}

export function createOrdersRouter(
  database: AppDatabase,
  locationStore: LocationStore,
  eventBus: TrackingEventBus,
  dispatchService: DispatchService,
  dispatchQueue: DispatchQueue,
  config: AppConfig,
): Router {
  const router = Router();
  const requireAuth = createAuthMiddleware(config.jwtSecret);
  const requireSseAuth = createAuthMiddleware(config.jwtSecret, { allowQueryToken: true });

  // List orders visible to current user
  router.get('/', requireAuth, (req, res, next) => {
    try {
      const user = req.user!;
      const limit = Math.min(100, Math.max(1, Number.parseInt(String(req.query.limit ?? '50'), 10) || 50));
      let rows: OrderRecord[];

      if (user.role === 'admin') {
        rows = database.db
          .prepare('SELECT * FROM orders ORDER BY placed_at DESC LIMIT ?')
          .all(limit) as unknown as OrderRecord[];
      } else if (user.role === 'restaurant') {
        rows = database.db
          .prepare('SELECT * FROM orders WHERE restaurant_id = ? ORDER BY placed_at DESC LIMIT ?')
          .all(user.sub, limit) as unknown as OrderRecord[];
      } else if (user.role === 'rider') {
        rows = database.db
          .prepare('SELECT * FROM orders WHERE assigned_rider_id = ? ORDER BY placed_at DESC LIMIT ?')
          .all(user.sub, limit) as unknown as OrderRecord[];
      } else {
        rows = database.db
          .prepare('SELECT * FROM orders WHERE customer_id = ? ORDER BY placed_at DESC LIMIT ?')
          .all(user.sub, limit) as unknown as OrderRecord[];
      }

      const orders = rows.map((row) =>
        formatOrderResponse(row, row.assigned_rider_id ? locationStore.getLocation(row.assigned_rider_id) : null),
      );
      res.json({ orders, count: orders.length });
    } catch (err) {
      next(err);
    }
  });

  // POST /api/orders (Idempotent order creation)
  router.post('/', requireAuth, requireRole('customer', 'admin'), (req, res, next) => {
    try {
      const body = parseWithSchema(createOrderSchema, req.body);
      const user = req.user!;
      const idempotencyKeyRaw = req.header('idempotency-key');
      const idempotencyKey = idempotencyKeyRaw ? idempotencyKeyRaw.trim() : null;

      if (idempotencyKey && idempotencyKey.length > 256) {
        throw new AppError(400, 'VALIDATION_ERROR', 'Idempotency-Key header must be <= 256 characters');
      }

      const payloadHash = sha256Hex(JSON.stringify(body));

      const result = database.transaction<{ order: OrderRecord; replayed: boolean }>(() => {
        if (idempotencyKey) {
          const existing = database.db
            .prepare('SELECT * FROM orders WHERE customer_id = ? AND idempotency_key = ?')
            .get(user.sub, idempotencyKey) as unknown as OrderRecord | undefined;

          if (existing) {
            if (existing.idempotency_hash && existing.idempotency_hash !== payloadHash) {
              throw new AppError(
                409,
                'IDEMPOTENCY_KEY_CONFLICT',
                'Idempotency-Key was already used with a different request payload',
              );
            }
            return { order: existing, replayed: true };
          }
        }

        const restaurant = database.db
          .prepare(`SELECT id, lat, lng FROM users WHERE id = ? AND role = 'restaurant'`)
          .get(body.restaurant_id) as unknown as Pick<UserRecord, 'id' | 'lat' | 'lng'> | undefined;

        if (!restaurant) {
          throw new AppError(404, 'RESTAURANT_NOT_FOUND', `Restaurant '${body.restaurant_id}' not found`);
        }

        const items = body.items ?? [{ name: 'Signature Combo', quantity: 1, unit_price: body.total ?? 250 }];
        const computedSubtotal = items.reduce((sum, item) => sum + item.quantity * item.unit_price, 0);
        const subtotal = Number((body.total ?? computedSubtotal).toFixed(2));

        const surge = dispatchService.computeSurgeInfo();
        const surgeFee = surge.surge_multiplier > 1.0 ? Number(((surge.surge_multiplier - 1.0) * 20).toFixed(2)) : 0;
        const total = body.total !== undefined ? Number(body.total.toFixed(2)) : Number((subtotal + surgeFee).toFixed(2));

        const pickupLat = body.pickup?.lat ?? restaurant.lat ?? 12.9716;
        const pickupLng = body.pickup?.lng ?? restaurant.lng ?? 77.5946;
        const dropoffLat = body.dropoff?.lat ?? pickupLat + 0.015;
        const dropoffLng = body.dropoff?.lng ?? pickupLng + 0.015;

        const now = Date.now();
        const orderId = newId('ord');

        database.db
          .prepare(
            `INSERT INTO orders (
               id, customer_id, restaurant_id, status, payment_status,
               total, subtotal, surge_multiplier, surge_fee, items_json,
               pickup_lat, pickup_lng, dropoff_lat, dropoff_lng,
               idempotency_key, idempotency_hash, notes, placed_at, updated_at
             ) VALUES (?, ?, ?, 'PLACED', 'PENDING', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(
            orderId,
            user.sub,
            restaurant.id,
            total,
            subtotal,
            surge.surge_multiplier,
            surgeFee,
            JSON.stringify(items),
            pickupLat,
            pickupLng,
            dropoffLat,
            dropoffLng,
            idempotencyKey,
            idempotencyKey ? payloadHash : null,
            body.notes ?? null,
            now,
            now,
          );

        database.recordOrderEvent(
          orderId,
          'ORDER_PLACED',
          null,
          'PLACED',
          user.sub,
          user.role,
          { total, surge_multiplier: surge.surge_multiplier, idempotent: Boolean(idempotencyKey) },
          now,
        );

        const created = database.db
          .prepare('SELECT * FROM orders WHERE id = ?')
          .get(orderId) as unknown as OrderRecord;

        return { order: created, replayed: false };
      });

      const response = formatOrderResponse(
        result.order,
        result.order.assigned_rider_id ? locationStore.getLocation(result.order.assigned_rider_id) : null,
      );

      if (result.replayed) {
        res.setHeader('Idempotency-Replayed', 'true');
        res.status(200).json(response);
        return;
      }

      eventBus.publish(response.id, {
        type: 'status.changed',
        data: { order: response, status: response.status },
      });

      res.status(201).json(response);
    } catch (err) {
      next(err);
    }
  });

  // GET /api/orders/:id
  router.get('/:id', requireAuth, (req, res, next) => {
    try {
      const order = database.db
        .prepare('SELECT * FROM orders WHERE id = ?')
        .get(req.params.id) as unknown as OrderRecord | undefined;

      if (!order) {
        throw new AppError(404, 'ORDER_NOT_FOUND', `Order '${req.params.id}' not found`);
      }

      if (!canAccessOrder(order, req.user!.sub, req.user!.role)) {
        throw new AppError(403, 'FORBIDDEN', 'You do not have access to this order');
      }

      const riderLocation = order.assigned_rider_id ? locationStore.getLocation(order.assigned_rider_id) : null;
      res.json(formatOrderResponse(order, riderLocation));
    } catch (err) {
      next(err);
    }
  });

  // POST /api/orders/:id/status
  router.post('/:id/status', requireAuth, (req, res, next) => {
    try {
      const body = parseWithSchema(updateStatusSchema, req.body);
      const user = req.user!;
      const targetStatus = body.status as OrderStatus;

      const updatedOrder = database.transaction<OrderRecord>(() => {
        const order = database.db
          .prepare('SELECT * FROM orders WHERE id = ?')
          .get(req.params.id) as unknown as OrderRecord | undefined;

        if (!order) {
          throw new AppError(404, 'ORDER_NOT_FOUND', `Order '${req.params.id}' not found`);
        }

        validateTransitionPermission(order, targetStatus, user.sub, user.role);

        const now = Date.now();
        const updates: string[] = ['status = ?', 'updated_at = ?'];
        const params: (string | number | null)[] = [targetStatus, now];

        if (targetStatus === 'ACCEPTED') {
          updates.push('accepted_at = COALESCE(accepted_at, ?)');
          params.push(now);
        } else if (targetStatus === 'READY') {
          updates.push('ready_at = COALESCE(ready_at, ?)');
          params.push(now);
        } else if (targetStatus === 'PICKED_UP') {
          updates.push('picked_up_at = COALESCE(picked_up_at, ?)');
          params.push(now);
        } else if (targetStatus === 'DELIVERED') {
          updates.push('delivered_at = COALESCE(delivered_at, ?)');
          params.push(now);
        } else if (targetStatus === 'CANCELLED') {
          updates.push('cancelled_at = COALESCE(cancelled_at, ?)', 'cancel_reason = ?');
          params.push(now, body.reason ?? 'cancelled_by_user');
          // Cancel any open pending offers
          database.db
            .prepare(`UPDATE dispatch_offers SET status = 'CANCELLED', responded_at = ? WHERE order_id = ? AND status = 'PENDING'`)
            .run(now, order.id);
        }

        params.push(order.id);
        database.db.prepare(`UPDATE orders SET ${updates.join(', ')} WHERE id = ?`).run(...params);

        database.recordOrderEvent(
          order.id,
          'STATUS_CHANGED',
          order.status,
          targetStatus,
          user.sub,
          user.role,
          body.reason ? { reason: body.reason } : undefined,
          now,
        );

        return database.db
          .prepare('SELECT * FROM orders WHERE id = ?')
          .get(order.id) as unknown as OrderRecord;
      });

      const riderLocation = updatedOrder.assigned_rider_id
        ? locationStore.getLocation(updatedOrder.assigned_rider_id)
        : null;
      const formatted = formatOrderResponse(updatedOrder, riderLocation);

      eventBus.publish(formatted.id, {
        type: 'status.changed',
        data: {
          order: formatted,
          status: formatted.status,
          eta: formatted.eta,
          rider_location: riderLocation,
        },
      });

      // Dispatch asynchronously when food is READY (never inside the HTTP request)
      if (targetStatus === 'READY' && !updatedOrder.assigned_rider_id) {
        dispatchQueue.enqueue(updatedOrder.id, 'order_ready');
      }

      res.json(formatted);
    } catch (err) {
      next(err);
    }
  });

  // GET /api/orders/:id/track (SSE Realtime Tracking)
  router.get('/:id/track', requireSseAuth, (req, res, next) => {
    try {
      const order = database.db
        .prepare('SELECT * FROM orders WHERE id = ?')
        .get(req.params.id) as unknown as OrderRecord | undefined;

      if (!order) {
        throw new AppError(404, 'ORDER_NOT_FOUND', `Order '${req.params.id}' not found`);
      }

      if (!canAccessOrder(order, req.user!.sub, req.user!.role)) {
        throw new AppError(403, 'FORBIDDEN', 'You do not have access to track this order');
      }

      res.setHeader('Content-Type', 'text/event-stream');
      res.setHeader('Cache-Control', 'no-cache, no-transform');
      res.setHeader('Connection', 'keep-alive');
      res.setHeader('X-Accel-Buffering', 'no');
      res.flushHeaders?.();

      const sendEvent = (eventType: string, payload: unknown) => {
        res.write(`event: ${eventType}\n`);
        res.write(`data: ${JSON.stringify(payload)}\n\n`);
      };

      const riderLocation = order.assigned_rider_id ? locationStore.getLocation(order.assigned_rider_id) : null;
      const snapshot = formatOrderResponse(order, riderLocation);

      sendEvent('snapshot', {
        type: 'snapshot',
        order_id: snapshot.id,
        timestamp: new Date().toISOString(),
        data: {
          order: snapshot,
          status: snapshot.status,
          rider_location: riderLocation,
          eta: snapshot.eta,
        },
      });

      const unsubscribe = eventBus.subscribe(order.id, (evt) => {
        sendEvent(evt.type, evt);
      });

      const heartbeat = setInterval(() => {
        sendEvent('heartbeat', {
          type: 'heartbeat',
          order_id: order.id,
          timestamp: new Date().toISOString(),
          data: {},
        });
      }, 15_000);
      heartbeat.unref?.();

      req.on('close', () => {
        clearInterval(heartbeat);
        unsubscribe();
      });
    } catch (err) {
      next(err);
    }
  });

  return router;
}
