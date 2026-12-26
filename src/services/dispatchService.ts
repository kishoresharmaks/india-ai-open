import type { AppConfig } from '../config.js';
import type { AppDatabase } from '../db/database.js';
import { AppError } from '../errors.js';
import type { DispatchOfferRecord, OrderRecord, UserRecord } from '../types.js';
import { newId } from '../utils/crypto.js';
import { computeBatchDetourKm } from '../utils/geo.js';
import { logger } from '../utils/logger.js';
import type { TrackingEventBus } from './eventBus.js';
import type { LocationStore } from './locationStore.js';
import { formatOrderResponse } from './orderStateMachine.js';

export interface DispatchAttemptResult {
  action: 'OFFER_CREATED' | 'ALREADY_OFFERED' | 'ALREADY_ASSIGNED' | 'NOT_DISPATCHABLE' | 'NO_RIDER_AVAILABLE';
  order_id: string;
  offer_id?: string;
  rider_id?: string;
  distance_km?: number;
  batched_with_order_id?: string | null;
  surge_multiplier?: number;
}

export interface RiderOfferSummary {
  offer_id: string;
  order_id: string;
  status: string;
  distance_km: number;
  surge_multiplier: number;
  batched_with_order_id: string | null;
  expires_at: string;
  pickup: { lat: number; lng: number };
  dropoff: { lat: number; lng: number };
}

export interface SurgeInfo {
  unassigned_ready_orders: number;
  available_online_riders: number;
  demand_supply_ratio: number;
  surge_multiplier: number;
  level: 'NORMAL' | 'MODERATE' | 'HIGH' | 'CRITICAL';
}

export class DispatchService {
  private totalOffersCreated = 0;
  private totalOffersAccepted = 0;
  private totalOffersExpired = 0;
  private totalOffersRejected = 0;
  private totalBatchedAssignments = 0;

  constructor(
    private readonly database: AppDatabase,
    private readonly locationStore: LocationStore,
    private readonly eventBus: TrackingEventBus,
    private readonly config: AppConfig,
  ) {}

  public getMetrics() {
    return {
      total_offers_created: this.totalOffersCreated,
      total_offers_accepted: this.totalOffersAccepted,
      total_offers_expired: this.totalOffersExpired,
      total_offers_rejected: this.totalOffersRejected,
      total_batched_assignments: this.totalBatchedAssignments,
    };
  }

  public getRiderActiveLoad(riderId: string): number {
    const row = this.database.db
      .prepare(
        `SELECT COUNT(*) AS cnt FROM orders
         WHERE assigned_rider_id = ? AND status IN ('READY', 'PICKED_UP')`,
      )
      .get(riderId) as unknown as { cnt: number };
    return row.cnt;
  }

  private getRiderActiveOrders(riderId: string): OrderRecord[] {
    return this.database.db
      .prepare(
        `SELECT * FROM orders
         WHERE assigned_rider_id = ? AND status IN ('READY', 'PICKED_UP')`,
      )
      .all(riderId) as unknown as OrderRecord[];
  }

  public computeSurgeInfo(nowMs: number = Date.now()): SurgeInfo {
    const readyRow = this.database.db
      .prepare(
        `SELECT COUNT(*) AS cnt FROM orders
         WHERE status = 'READY' AND assigned_rider_id IS NULL`,
      )
      .get() as unknown as { cnt: number };
    const unassignedReady = readyRow.cnt;
    const onlineRiders = this.locationStore.getOnlineRiderCount(nowMs);
    const ratio = onlineRiders === 0 ? unassignedReady : Number((unassignedReady / onlineRiders).toFixed(2));

    let multiplier = 1.0;
    let level: SurgeInfo['level'] = 'NORMAL';
    if (ratio >= 2.0) {
      multiplier = 1.8;
      level = 'CRITICAL';
    } else if (ratio >= 1.2) {
      multiplier = 1.5;
      level = 'HIGH';
    } else if (ratio >= 0.7) {
      multiplier = 1.25;
      level = 'MODERATE';
    }

    return {
      unassigned_ready_orders: unassignedReady,
      available_online_riders: onlineRiders,
      demand_supply_ratio: ratio,
      surge_multiplier: multiplier,
      level,
    };
  }

  private getSearchRadii(): number[] {
    const radii: number[] = [];
    let current = Math.max(0.5, this.config.initialSearchRadiusKm);
    const maxR = Math.max(current, this.config.maxSearchRadiusKm);
    while (current < maxR) {
      radii.push(Number(current.toFixed(2)));
      current *= 2;
    }
    radii.push(maxR);
    return radii;
  }

  /**
   * Atomically selects the nearest eligible online rider and creates a dispatch offer.
   * Called strictly by the async dispatch worker queue, never inside HTTP handlers.
   */
  public attemptDispatch(orderId: string, nowMs: number = Date.now()): DispatchAttemptResult {
    const publishHolder: { value: { orderId: string; offer: DispatchOfferRecord } | null } = { value: null };

    const result = this.database.transaction<DispatchAttemptResult>(() => {
      const order = this.database.db
        .prepare('SELECT * FROM orders WHERE id = ?')
        .get(orderId) as unknown as OrderRecord | undefined;

      if (!order || order.status !== 'READY') {
        return { action: 'NOT_DISPATCHABLE', order_id: orderId };
      }
      if (order.assigned_rider_id !== null) {
        return { action: 'ALREADY_ASSIGNED', order_id: orderId };
      }

      // If an active non-expired offer already exists for this order, do not create a duplicate offer
      const activeOffer = this.database.db
        .prepare(
          `SELECT * FROM dispatch_offers
           WHERE order_id = ? AND status = 'PENDING' AND expires_at > ?
           LIMIT 1`,
        )
        .get(orderId, nowMs) as unknown as DispatchOfferRecord | undefined;

      if (activeOffer) {
        return {
          action: 'ALREADY_OFFERED',
          order_id: orderId,
          offer_id: activeOffer.id,
          rider_id: activeOffer.rider_id,
        };
      }

      // Exclude riders who already expired or rejected this order in this dispatch cycle
      const excludedRows = this.database.db
        .prepare(
          `SELECT DISTINCT rider_id FROM dispatch_offers
           WHERE order_id = ? AND status IN ('EXPIRED', 'REJECTED', 'PENDING')`,
        )
        .all(orderId) as unknown as Array<{ rider_id: string }>;
      const excludedRiderIds = new Set(excludedRows.map((r) => r.rider_id));

      // Also track riders who already hold a pending offer on another order?
      // Allow a rider with capacity >= 2 to receive offers up to their capacity;
      // prefer riders with fewer pending offers & zero active load first.
      const pickup = { lat: order.pickup_lat, lng: order.pickup_lng };
      const dropoff = { lat: order.dropoff_lat, lng: order.dropoff_lng };
      const surge = this.computeSurgeInfo(nowMs);

      let chosen: {
        rider_id: string;
        distance_km: number;
        batched_with_order_id: string | null;
        score: number;
      } | null = null;

      for (const radiusKm of this.getSearchRadii()) {
        const nearby = this.locationStore.findNearbyOnlineRiders(pickup, radiusKm, {
          excludeRiderIds: excludedRiderIds,
          nowMs,
        });
        if (nearby.length === 0) continue;

        for (const candidate of nearby) {
          const rider = this.database.db
            .prepare(`SELECT id, capacity FROM users WHERE id = ? AND role = 'rider'`)
            .get(candidate.rider_id) as unknown as Pick<UserRecord, 'id' | 'capacity'> | undefined;
          if (!rider) continue;

          const activeOrders = this.getRiderActiveOrders(rider.id);
          if (activeOrders.length >= rider.capacity) continue;

          // Pending offers currently held by this rider count lightly against immediate score
          const pendingRow = this.database.db
            .prepare(
              `SELECT COUNT(*) AS cnt FROM dispatch_offers
               WHERE rider_id = ? AND status = 'PENDING' AND expires_at > ?`,
            )
            .get(rider.id, nowMs) as unknown as { cnt: number };

          let batchedWithOrderId: string | null = null;
          let score = candidate.distance_km + pendingRow.cnt * 1.5;

          if (activeOrders.length > 0) {
            // Bonus: Route batching check for riders carrying 1 order with capacity >= 2
            const existing = activeOrders[0];
            const pickupGap = computeBatchDetourKm(
              { lat: existing.pickup_lat, lng: existing.pickup_lng },
              { lat: existing.dropoff_lat, lng: existing.dropoff_lng },
              pickup,
              dropoff,
            );
            const existingPickupDist = Math.hypot(
              (existing.pickup_lat - pickup.lat) * 111.32,
              (existing.pickup_lng - pickup.lng) * 111.32 * Math.cos((pickup.lat * Math.PI) / 180),
            );

            if (existingPickupDist <= this.config.batchPickupMaxKm && pickupGap <= this.config.batchMaxDetourKm) {
              batchedWithOrderId = existing.id;
              // Small preference penalty vs completely idle rider at exact same distance,
              // but bonus during surge so batching relieves demand pressure!
              const batchPenalty = surge.surge_multiplier >= 1.5 ? 0.3 : 1.0;
              score = candidate.distance_km + batchPenalty + pendingRow.cnt * 1.5;
            } else {
              // Not route-compatible for batching — deprioritize strongly
              score = candidate.distance_km + 5.0 + pendingRow.cnt * 1.5;
            }
          }

          if (!chosen || score < chosen.score) {
            chosen = {
              rider_id: rider.id,
              distance_km: candidate.distance_km,
              batched_with_order_id: batchedWithOrderId,
              score,
            };
          }
        }

        if (chosen) break;
      }

      if (!chosen) {
        return { action: 'NO_RIDER_AVAILABLE', order_id: orderId, surge_multiplier: surge.surge_multiplier };
      }

      const offerId = newId('off');
      const expiresAt = nowMs + this.config.offerTtlSeconds * 1000;
      const attemptNumber = order.dispatch_attempts + 1;

      this.database.db
        .prepare(
          `INSERT INTO dispatch_offers
             (id, order_id, rider_id, status, distance_km, surge_multiplier, batched_with_order_id, attempt_number, created_at, expires_at)
           VALUES (?, ?, ?, 'PENDING', ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          offerId,
          orderId,
          chosen.rider_id,
          chosen.distance_km,
          surge.surge_multiplier,
          chosen.batched_with_order_id,
          attemptNumber,
          nowMs,
          expiresAt,
        );

      this.database.db
        .prepare(`UPDATE orders SET dispatch_attempts = ?, updated_at = ? WHERE id = ?`)
        .run(attemptNumber, nowMs, orderId);

      this.database.recordOrderEvent(
        orderId,
        'OFFER_CREATED',
        order.status,
        order.status,
        'dispatch_worker',
        'admin',
        {
          offer_id: offerId,
          rider_id: chosen.rider_id,
          distance_km: chosen.distance_km,
          expires_at: new Date(expiresAt).toISOString(),
          batched_with_order_id: chosen.batched_with_order_id,
          surge_multiplier: surge.surge_multiplier,
        },
        nowMs,
      );

      this.totalOffersCreated += 1;

      publishHolder.value = {
        orderId,
        offer: {
          id: offerId,
          order_id: orderId,
          rider_id: chosen.rider_id,
          status: 'PENDING',
          distance_km: chosen.distance_km,
          surge_multiplier: surge.surge_multiplier,
          batched_with_order_id: chosen.batched_with_order_id,
          attempt_number: attemptNumber,
          created_at: nowMs,
          expires_at: expiresAt,
          responded_at: null,
        },
      };

      return {
        action: 'OFFER_CREATED',
        order_id: orderId,
        offer_id: offerId,
        rider_id: chosen.rider_id,
        distance_km: chosen.distance_km,
        batched_with_order_id: chosen.batched_with_order_id,
        surge_multiplier: surge.surge_multiplier,
      };
    });

    if (publishHolder.value) {
      const { orderId: pubOrderId, offer: pubOffer } = publishHolder.value;
      this.eventBus.publish(pubOrderId, {
        type: 'offer.created',
        data: {
          offer_id: pubOffer.id,
          rider_id: pubOffer.rider_id,
          distance_km: pubOffer.distance_km,
          expires_at: new Date(pubOffer.expires_at).toISOString(),
          batched_with_order_id: pubOffer.batched_with_order_id,
        },
      });
    }

    return result;
  }

  /**
   * Atomically accepts a dispatch offer with strict double-assignment and capacity guards.
   * Rejects late accepts after the 30-second offer TTL has expired.
   */
  public acceptOffer(riderId: string, offerId: string, nowMs: number = Date.now()) {
    let errorToThrow: AppError | null = null;
    let assignedOrder: OrderRecord | null = null;
    let acceptedOffer: DispatchOfferRecord | null = null;

    this.database.transaction(() => {
      const offer = this.database.db
        .prepare('SELECT * FROM dispatch_offers WHERE id = ?')
        .get(offerId) as unknown as DispatchOfferRecord | undefined;

      if (!offer) {
        errorToThrow = new AppError(404, 'OFFER_NOT_FOUND', `Offer '${offerId}' not found`);
        return;
      }

      if (offer.rider_id !== riderId) {
        errorToThrow = new AppError(403, 'FORBIDDEN', 'Offer does not belong to this rider');
        return;
      }

      const order = this.database.db
        .prepare('SELECT * FROM orders WHERE id = ?')
        .get(offer.order_id) as unknown as OrderRecord | undefined;

      if (!order) {
        errorToThrow = new AppError(404, 'ORDER_NOT_FOUND', `Order '${offer.order_id}' not found`);
        return;
      }

      // Idempotent accept if already accepted by this exact rider for this order
      if (offer.status === 'ACCEPTED' && order.assigned_rider_id === riderId) {
        assignedOrder = order;
        acceptedOffer = offer;
        return;
      }

      if (offer.status === 'EXPIRED' || (offer.status === 'PENDING' && offer.expires_at <= nowMs)) {
        if (offer.status === 'PENDING') {
          this.database.db
            .prepare(`UPDATE dispatch_offers SET status = 'EXPIRED', responded_at = ? WHERE id = ?`)
            .run(nowMs, offer.id);
          this.database.recordOrderEvent(
            order.id,
            'OFFER_EXPIRED',
            order.status,
            order.status,
            riderId,
            'rider',
            { offer_id: offer.id, reason: 'late_accept_after_timeout' },
            nowMs,
          );
          this.totalOffersExpired += 1;
        }
        errorToThrow = new AppError(
          409,
          'OFFER_EXPIRED',
          `Offer '${offerId}' expired at ${new Date(offer.expires_at).toISOString()} and can no longer be accepted`,
        );
        return;
      }

      if (offer.status !== 'PENDING') {
        errorToThrow = new AppError(
          409,
          'OFFER_NOT_PENDING',
          `Offer '${offerId}' is already in status '${offer.status}'`,
        );
        return;
      }

      if (order.status !== 'READY') {
        this.database.db
          .prepare(`UPDATE dispatch_offers SET status = 'CANCELLED', responded_at = ? WHERE id = ?`)
          .run(nowMs, offer.id);
        errorToThrow = new AppError(
          409,
          'INVALID_ORDER_STATE',
          `Order '${order.id}' is in status '${order.status}' and cannot be assigned`,
        );
        return;
      }

      // CRITICAL DOUBLE-ASSIGNMENT GUARD
      if (order.assigned_rider_id !== null) {
        this.database.db
          .prepare(`UPDATE dispatch_offers SET status = 'CANCELLED', responded_at = ? WHERE id = ?`)
          .run(nowMs, offer.id);
        errorToThrow = new AppError(
          409,
          'ORDER_ALREADY_ASSIGNED',
          `Order '${order.id}' is already assigned to another rider`,
        );
        return;
      }

      // CRITICAL CAPACITY GUARD
      const rider = this.database.db
        .prepare(`SELECT id, capacity FROM users WHERE id = ? AND role = 'rider'`)
        .get(riderId) as unknown as Pick<UserRecord, 'id' | 'capacity'> | undefined;

      if (!rider) {
        errorToThrow = new AppError(404, 'RIDER_NOT_FOUND', `Rider '${riderId}' not found`);
        return;
      }

      const activeLoad = this.getRiderActiveLoad(riderId);
      if (activeLoad >= rider.capacity) {
        errorToThrow = new AppError(
          409,
          'RIDER_AT_CAPACITY',
          `Rider '${riderId}' is already at maximum capacity (${activeLoad}/${rider.capacity})`,
        );
        return;
      }

      // Atomic conditional UPDATE as belt-and-suspenders guard
      const updateResult = this.database.db
        .prepare(
          `UPDATE orders
           SET assigned_rider_id = ?,
               assigned_at = ?,
               batched_with_order_id = ?,
               updated_at = ?
           WHERE id = ? AND assigned_rider_id IS NULL AND status = 'READY'`,
        )
        .run(riderId, nowMs, offer.batched_with_order_id, nowMs, order.id);

      if (Number(updateResult.changes) !== 1) {
        errorToThrow = new AppError(
          409,
          'ORDER_ALREADY_ASSIGNED',
          `Order '${order.id}' was just assigned to another rider`,
        );
        return;
      }

      this.database.db
        .prepare(`UPDATE dispatch_offers SET status = 'ACCEPTED', responded_at = ? WHERE id = ?`)
        .run(nowMs, offer.id);

      // Cancel all other pending offers for this order
      this.database.db
        .prepare(
          `UPDATE dispatch_offers
           SET status = 'CANCELLED', responded_at = ?
           WHERE order_id = ? AND id != ? AND status = 'PENDING'`,
        )
        .run(nowMs, order.id, offer.id);

      this.database.recordOrderEvent(
        order.id,
        'ORDER_ASSIGNED',
        order.status,
        order.status,
        riderId,
        'rider',
        {
          offer_id: offer.id,
          rider_id: riderId,
          active_load_after: activeLoad + 1,
          capacity: rider.capacity,
          batched_with_order_id: offer.batched_with_order_id,
        },
        nowMs,
      );

      this.totalOffersAccepted += 1;
      if (offer.batched_with_order_id) {
        this.totalBatchedAssignments += 1;
      }

      assignedOrder = this.database.db
        .prepare('SELECT * FROM orders WHERE id = ?')
        .get(order.id) as unknown as OrderRecord;
      acceptedOffer = { ...offer, status: 'ACCEPTED', responded_at: nowMs };
    });

    if (errorToThrow) {
      throw errorToThrow;
    }

    const riderLocation = this.locationStore.getLocation(riderId, nowMs);
    const formatted = formatOrderResponse(assignedOrder!, riderLocation);

    this.eventBus.publish(formatted.id, {
      type: 'order.assigned',
      data: {
        order: formatted,
        rider_id: riderId,
        offer_id: acceptedOffer!.id,
        batched_with_order_id: acceptedOffer!.batched_with_order_id,
        rider_location: riderLocation,
        eta: formatted.eta,
      },
    });

    return {
      offer_id: acceptedOffer!.id,
      order_id: formatted.id,
      rider_id: riderId,
      status: 'ACCEPTED',
      batched_with_order_id: acceptedOffer!.batched_with_order_id,
      order: formatted,
    };
  }

  public rejectOffer(riderId: string, offerId: string, nowMs: number = Date.now()) {
    const orderId = this.database.transaction<string>(() => {
      const offer = this.database.db
        .prepare('SELECT * FROM dispatch_offers WHERE id = ?')
        .get(offerId) as unknown as DispatchOfferRecord | undefined;

      if (!offer) {
        throw new AppError(404, 'OFFER_NOT_FOUND', `Offer '${offerId}' not found`);
      }
      if (offer.rider_id !== riderId) {
        throw new AppError(403, 'FORBIDDEN', 'Offer does not belong to this rider');
      }
      if (offer.status !== 'PENDING') {
        throw new AppError(409, 'OFFER_NOT_PENDING', `Offer '${offerId}' is '${offer.status}'`);
      }

      this.database.db
        .prepare(`UPDATE dispatch_offers SET status = 'REJECTED', responded_at = ? WHERE id = ?`)
        .run(nowMs, offerId);

      this.database.recordOrderEvent(
        offer.order_id,
        'OFFER_REJECTED',
        'READY',
        'READY',
        riderId,
        'rider',
        { offer_id: offerId },
        nowMs,
      );

      this.totalOffersRejected += 1;
      return offer.order_id;
    });

    return { offer_id: offerId, order_id: orderId, status: 'REJECTED' };
  }

  /**
   * Sweeps all expired PENDING offers and returns order IDs needing re-dispatch.
   */
  public sweepExpiredOffers(nowMs: number = Date.now()): string[] {
    const affectedOrderIds = this.database.transaction<string[]>(() => {
      const expired = this.database.db
        .prepare(
          `SELECT id, order_id, rider_id FROM dispatch_offers
           WHERE status = 'PENDING' AND expires_at <= ?`,
        )
        .all(nowMs) as unknown as Array<{ id: string; order_id: string; rider_id: string }>;

      if (expired.length === 0) return [];

      const updateStmt = this.database.db.prepare(
        `UPDATE dispatch_offers SET status = 'EXPIRED', responded_at = ? WHERE id = ? AND status = 'PENDING'`,
      );

      const orderIds = new Set<string>();
      for (const offer of expired) {
        const res = updateStmt.run(nowMs, offer.id);
        if (Number(res.changes) === 1) {
          this.totalOffersExpired += 1;
          orderIds.add(offer.order_id);
          this.database.recordOrderEvent(
            offer.order_id,
            'OFFER_EXPIRED',
            'READY',
            'READY',
            'dispatch_sweeper',
            'admin',
            { offer_id: offer.id, rider_id: offer.rider_id },
            nowMs,
          );
        }
      }

      return Array.from(orderIds);
    });

    if (affectedOrderIds.length > 0) {
      logger.info('dispatch.offers_expired', { count: affectedOrderIds.length });
    }

    return affectedOrderIds;
  }

  /**
   * Returns unassigned READY orders that do not currently have a live PENDING offer.
   */
  public findUnassignedReadyOrdersWithoutOffer(nowMs: number = Date.now()): string[] {
    const rows = this.database.db
      .prepare(
        `SELECT o.id FROM orders o
         WHERE o.status = 'READY'
           AND o.assigned_rider_id IS NULL
           AND NOT EXISTS (
             SELECT 1 FROM dispatch_offers d
             WHERE d.order_id = o.id AND d.status = 'PENDING' AND d.expires_at > ?
           )
         ORDER BY o.ready_at ASC
         LIMIT 200`,
      )
      .all(nowMs) as unknown as Array<{ id: string }>;
    return rows.map((r) => r.id);
  }

  public getActiveOffersForRider(riderId: string, nowMs: number = Date.now()): RiderOfferSummary[] {
    // Opportunistically expire overdue offers for this rider
    this.sweepExpiredOffers(nowMs);

    const rows = this.database.db
      .prepare(
        `SELECT d.id, d.order_id, d.status, d.distance_km, d.surge_multiplier,
                d.batched_with_order_id, d.expires_at,
                o.pickup_lat, o.pickup_lng, o.dropoff_lat, o.dropoff_lng
         FROM dispatch_offers d
         JOIN orders o ON o.id = d.order_id
         WHERE d.rider_id = ?
           AND d.status = 'PENDING'
           AND d.expires_at > ?
           AND o.assigned_rider_id IS NULL
           AND o.status = 'READY'
         ORDER BY d.created_at ASC`,
      )
      .all(riderId, nowMs) as unknown as Array<{
      id: string;
      order_id: string;
      status: string;
      distance_km: number;
      surge_multiplier: number;
      batched_with_order_id: string | null;
      expires_at: number;
      pickup_lat: number;
      pickup_lng: number;
      dropoff_lat: number;
      dropoff_lng: number;
    }>;

    return rows.map((row) => ({
      offer_id: row.id,
      order_id: row.order_id,
      status: row.status,
      distance_km: row.distance_km,
      surge_multiplier: row.surge_multiplier,
      batched_with_order_id: row.batched_with_order_id,
      expires_at: new Date(row.expires_at).toISOString(),
      pickup: { lat: row.pickup_lat, lng: row.pickup_lng },
      dropoff: { lat: row.dropoff_lat, lng: row.dropoff_lng },
    }));
  }
}
