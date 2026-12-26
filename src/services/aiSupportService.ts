import type { AppDatabase } from '../db/database.js';
import { AppError } from '../errors.js';
import type { DelayReason, DispatchOfferRecord, OrderEventRecord, OrderRecord } from '../types.js';
import { newId } from '../utils/crypto.js';
import { computeEta } from '../utils/geo.js';
import type { LocationStore } from './locationStore.js';

export interface ToolCallTrace {
  tool:
    | 'get_order_status'
    | 'get_order_timeline'
    | 'get_rider_location'
    | 'get_dispatch_history'
    | 'classify_delay_reason';
  args: Record<string, unknown>;
  result: Record<string, unknown>;
}

export interface DelayClassification {
  reason: DelayReason;
  severity: 'NONE' | 'LOW' | 'MEDIUM' | 'HIGH';
  summary: string;
  evidence: string[];
}

export interface SupportAskResponse {
  interaction_id: string;
  order_id: string;
  order_status: string;
  answer: string;
  grounded: true;
  grounding_mode: 'deterministic_tool_calling' | 'llm_tool_grounded';
  delay_classification: DelayClassification;
  recommended_action: string;
  tool_calls: ToolCallTrace[];
}

const KITCHEN_PREP_DELAY_MS = 15 * 60 * 1000;
const DISPATCH_WAIT_DELAY_MS = 2 * 60 * 1000;

export class AiSupportService {
  constructor(
    private readonly database: AppDatabase,
    private readonly locationStore: LocationStore,
  ) {}

  public ask(orderId: string, question: string, userId: string, userRole: string): SupportAskResponse {
    const order = this.database.db
      .prepare('SELECT * FROM orders WHERE id = ?')
      .get(orderId) as unknown as OrderRecord | undefined;

    if (!order) {
      throw new AppError(404, 'ORDER_NOT_FOUND', `Order '${orderId}' not found`);
    }

    if (
      userRole !== 'admin' &&
      order.customer_id !== userId &&
      order.restaurant_id !== userId &&
      order.assigned_rider_id !== userId
    ) {
      throw new AppError(403, 'FORBIDDEN', 'You do not have permission to query support for this order');
    }

    const nowMs = Date.now();
    const toolCalls: ToolCallTrace[] = [];

    // Tool 1: get_order_status
    const riderLocation = order.assigned_rider_id
      ? this.locationStore.getLocation(order.assigned_rider_id, nowMs)
      : null;
    const eta = computeEta(
      order.status,
      { lat: order.pickup_lat, lng: order.pickup_lng },
      { lat: order.dropoff_lat, lng: order.dropoff_lng },
      riderLocation,
      nowMs,
    );

    const statusResult = {
      order_id: order.id,
      status: order.status,
      payment_status: order.payment_status,
      total: order.total,
      assigned_rider_id: order.assigned_rider_id,
      dispatch_attempts: order.dispatch_attempts,
      cancel_reason: order.cancel_reason,
      eta_minutes: eta?.eta_minutes ?? null,
      eta_phase: eta?.phase ?? null,
    };
    toolCalls.push({
      tool: 'get_order_status',
      args: { order_id: order.id },
      result: statusResult,
    });

    // Tool 2: get_order_timeline
    const events = this.database.db
      .prepare(
        `SELECT event_type, from_status, to_status, created_at
         FROM order_events WHERE order_id = ? ORDER BY created_at ASC LIMIT 25`,
      )
      .all(order.id) as unknown as Array<Pick<OrderEventRecord, 'event_type' | 'from_status' | 'to_status' | 'created_at'>>;

    const timelineResult = {
      event_count: events.length,
      events: events.map((e) => ({
        event_type: e.event_type,
        from_status: e.from_status,
        to_status: e.to_status,
        at: new Date(e.created_at).toISOString(),
      })),
    };
    toolCalls.push({
      tool: 'get_order_timeline',
      args: { order_id: order.id },
      result: timelineResult,
    });

    // Tool 3: get_rider_location
    const riderLocationResult = {
      assigned: Boolean(order.assigned_rider_id),
      rider_id: order.assigned_rider_id,
      online: riderLocation?.online ?? false,
      lat: riderLocation?.lat ?? null,
      lng: riderLocation?.lng ?? null,
      last_ping_age_seconds: riderLocation
        ? Math.max(0, Math.round((nowMs - riderLocation.updated_at) / 1000))
        : null,
    };
    toolCalls.push({
      tool: 'get_rider_location',
      args: { rider_id: order.assigned_rider_id },
      result: riderLocationResult,
    });

    // Tool 4: get_dispatch_history
    const offers = this.database.db
      .prepare(
        `SELECT id, rider_id, status, distance_km, attempt_number, created_at, expires_at
         FROM dispatch_offers WHERE order_id = ? ORDER BY created_at DESC LIMIT 10`,
      )
      .all(order.id) as unknown as Array<
      Pick<DispatchOfferRecord, 'id' | 'rider_id' | 'status' | 'distance_km' | 'attempt_number' | 'created_at' | 'expires_at'>
    >;

    const expiredCount = offers.filter((o) => o.status === 'EXPIRED').length;
    const rejectedCount = offers.filter((o) => o.status === 'REJECTED').length;
    const activePending = offers.some((o) => o.status === 'PENDING' && o.expires_at > nowMs);

    const dispatchResult = {
      total_offers: offers.length,
      expired_offers: expiredCount,
      rejected_offers: rejectedCount,
      has_active_pending_offer: activePending,
    };
    toolCalls.push({
      tool: 'get_dispatch_history',
      args: { order_id: order.id },
      result: dispatchResult,
    });

    // Tool 5: classify_delay_reason
    const delay = this.classifyDelay(order, riderLocation?.online ?? null, riderLocation?.updated_at ?? null, expiredCount, nowMs);
    toolCalls.push({
      tool: 'classify_delay_reason',
      args: { order_id: order.id },
      result: { ...delay },
    });

    // Build strictly grounded answer from real tool outputs only
    const answer = this.synthesizeGroundedAnswer(order, question, eta?.eta_minutes ?? null, riderLocationResult, delay, activePending);
    const recommendedAction = this.recommendAction(order, delay);
    const interactionId = newId('sup');

    this.database.db
      .prepare(
        `INSERT INTO support_interactions (id, order_id, user_id, question, answer, delay_reason, tool_calls_json, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(interactionId, order.id, userId, question, answer, delay.reason, JSON.stringify(toolCalls), nowMs);

    return {
      interaction_id: interactionId,
      order_id: order.id,
      order_status: order.status,
      answer,
      grounded: true,
      grounding_mode: 'deterministic_tool_calling',
      delay_classification: delay,
      recommended_action: recommendedAction,
      tool_calls: toolCalls,
    };
  }

  public classifyDelay(
    order: OrderRecord,
    riderOnline: boolean | null,
    riderLastPingAt: number | null,
    expiredOffersCount: number,
    nowMs: number = Date.now(),
  ): DelayClassification {
    const evidence: string[] = [];

    if (order.status === 'CANCELLED') {
      evidence.push(`Order status is CANCELLED${order.cancel_reason ? ` (reason: ${order.cancel_reason})` : ''}.`);
      return {
        reason: 'ORDER_CANCELLED',
        severity: 'LOW',
        summary: 'Order was cancelled and is no longer active.',
        evidence,
      };
    }

    if (order.status === 'DELIVERED') {
      evidence.push('Order status is DELIVERED.');
      return {
        reason: 'NONE',
        severity: 'NONE',
        summary: 'Order has been delivered with no active delay.',
        evidence,
      };
    }

    if (order.status === 'PLACED' && order.payment_status !== 'SUCCEEDED') {
      const ageMin = Math.round((nowMs - order.placed_at) / 60000);
      evidence.push(`Payment status is ${order.payment_status} (${ageMin}m since placement).`);
      return {
        reason: 'PAYMENT_PENDING',
        severity: ageMin >= 5 ? 'MEDIUM' : 'LOW',
        summary: 'Order is waiting for payment confirmation before the restaurant can accept it.',
        evidence,
      };
    }

    if (order.status === 'ACCEPTED') {
      const prepAgeMs = nowMs - (order.accepted_at ?? order.placed_at);
      if (prepAgeMs >= KITCHEN_PREP_DELAY_MS) {
        evidence.push(`Order has been in ACCEPTED status for ${Math.round(prepAgeMs / 60000)} minutes.`);
        return {
          reason: 'KITCHEN_PREP_DELAY',
          severity: 'MEDIUM',
          summary: 'Kitchen preparation is taking longer than expected.',
          evidence,
        };
      }
      return {
        reason: 'NONE',
        severity: 'NONE',
        summary: 'Order is being prepared by the restaurant on schedule.',
        evidence: [`Accepted ${Math.round(prepAgeMs / 60000)}m ago.`],
      };
    }

    if (order.status === 'READY' && !order.assigned_rider_id) {
      const waitMs = nowMs - (order.ready_at ?? order.updated_at);
      if (expiredOffersCount > 0 || waitMs >= DISPATCH_WAIT_DELAY_MS) {
        if (expiredOffersCount > 0) evidence.push(`${expiredOffersCount} rider offer(s) timed out.`);
        evidence.push(`Waiting ${Math.round(waitMs / 1000)}s since READY for a rider.`);
        return {
          reason: 'DISPATCH_TIMEOUT_NO_RIDER',
          severity: expiredOffersCount >= 2 || waitMs >= 5 * 60 * 1000 ? 'HIGH' : 'MEDIUM',
          summary: 'Dispatch is searching for an available rider after wait or offer timeout.',
          evidence,
        };
      }
      return {
        reason: 'NONE',
        severity: 'NONE',
        summary: 'Order is READY and dispatch is actively assigning a nearby rider.',
        evidence: [`Waiting ${Math.round(waitMs / 1000)}s since READY.`],
      };
    }

    if (order.assigned_rider_id && riderOnline === false) {
      const silentSec = riderLastPingAt ? Math.round((nowMs - riderLastPingAt) / 1000) : null;
      evidence.push(
        silentSec !== null
          ? `Assigned rider ${order.assigned_rider_id} has not sent a GPS ping for ${silentSec}s.`
          : `Assigned rider ${order.assigned_rider_id} has no recent GPS ping.`,
      );
      return {
        reason: 'RIDER_OFFLINE',
        severity: 'HIGH',
        summary: 'Assigned rider appears offline due to missing location pings (>60s).',
        evidence,
      };
    }

    if (order.status === 'PICKED_UP') {
      const transitMin = Math.round((nowMs - (order.picked_up_at ?? order.updated_at)) / 60000);
      if (transitMin >= 25) {
        evidence.push(`Order has been in transit (PICKED_UP) for ${transitMin} minutes.`);
        return {
          reason: 'TRAFFIC_OR_LONG_DISTANCE',
          severity: 'MEDIUM',
          summary: 'Delivery transit is taking longer than average city travel time.',
          evidence,
        };
      }
      return {
        reason: 'NONE',
        severity: 'NONE',
        summary: 'Rider has picked up the order and is en route to the customer.',
        evidence: [`In transit for ${transitMin}m.`],
      };
    }

    return {
      reason: 'NONE',
      severity: 'NONE',
      summary: 'Order is progressing normally.',
      evidence: [`Current status: ${order.status}.`],
    };
  }

  private synthesizeGroundedAnswer(
    order: OrderRecord,
    question: string,
    etaMinutes: number | null,
    riderLoc: { assigned: boolean; rider_id: string | null; online: boolean; last_ping_age_seconds: number | null },
    delay: DelayClassification,
    activePendingOffer: boolean,
  ): string {
    const q = question.toLowerCase();
    const askingWhyLate = q.includes('late') || q.includes('delay') || q.includes('slow') || q.includes('why');

    const parts: string[] = [`Order ${order.id} is currently ${order.status} (payment: ${order.payment_status}).`];

    if (order.status === 'DELIVERED') {
      parts.push('It has been delivered.');
    } else if (order.status === 'CANCELLED') {
      parts.push(order.cancel_reason ? `Cancellation reason: ${order.cancel_reason}.` : 'This order was cancelled.');
    } else if (order.status === 'PLACED') {
      parts.push('Waiting for payment confirmation before the restaurant accepts it.');
    } else if (order.status === 'ACCEPTED') {
      parts.push('The restaurant is preparing your food.');
    } else if (order.status === 'READY' && !order.assigned_rider_id) {
      parts.push(
        activePendingOffer
          ? 'Food is ready and an offer is currently pending with a nearby rider.'
          : 'Food is ready and our dispatch system is searching for an available rider.',
      );
    } else if (order.assigned_rider_id) {
      const onlineText = riderLoc.online
        ? `online (last ping ${riderLoc.last_ping_age_seconds ?? 0}s ago)`
        : `currently offline (last ping ${riderLoc.last_ping_age_seconds ?? 'unknown'}s ago)`;
      parts.push(`Assigned rider ${order.assigned_rider_id} is ${onlineText}.`);
    }

    if (etaMinutes !== null && order.status !== 'DELIVERED' && order.status !== 'CANCELLED') {
      parts.push(`Current estimated ETA: ${etaMinutes} min.`);
    }

    if (askingWhyLate || delay.reason !== 'NONE') {
      parts.push(`Delay classification: ${delay.reason} — ${delay.summary}`);
    }

    return parts.join(' ');
  }

  private recommendAction(order: OrderRecord, delay: DelayClassification): string {
    switch (delay.reason) {
      case 'PAYMENT_PENDING':
        return 'Complete payment to allow the restaurant to accept the order.';
      case 'KITCHEN_PREP_DELAY':
        return 'Ops should contact the restaurant to confirm updated ready time.';
      case 'DISPATCH_TIMEOUT_NO_RIDER':
        return 'Keep dispatch sweeping expanded radius or enable surge incentive to attract nearby riders.';
      case 'RIDER_OFFLINE':
        return 'Ops should contact the assigned rider or reassign the order if unreachable.';
      case 'TRAFFIC_OR_LONG_DISTANCE':
        return 'Monitor live tracking ETA and notify the customer of extended transit.';
      case 'ORDER_CANCELLED':
        return 'No further action needed; verify refund if payment succeeded.';
      default:
        return order.status === 'DELIVERED'
          ? 'No action required.'
          : 'Continue tracking live updates on /api/orders/:id/track.';
    }
  }

  public getOpsDelaySummary(nowMs: number = Date.now()) {
    const activeOrders = this.database.db
      .prepare(`SELECT * FROM orders WHERE status NOT IN ('DELIVERED', 'CANCELLED') ORDER BY updated_at DESC LIMIT 500`)
      .all() as unknown as OrderRecord[];

    const counts: Record<string, number> = {};
    const flagged: Array<{
      order_id: string;
      status: string;
      delay_reason: DelayReason;
      severity: string;
      summary: string;
    }> = [];

    for (const order of activeOrders) {
      const riderLoc = order.assigned_rider_id
        ? this.locationStore.getLocation(order.assigned_rider_id, nowMs)
        : null;
      const expiredRow = this.database.db
        .prepare(`SELECT COUNT(*) AS cnt FROM dispatch_offers WHERE order_id = ? AND status = 'EXPIRED'`)
        .get(order.id) as unknown as { cnt: number };

      const classification = this.classifyDelay(
        order,
        riderLoc?.online ?? null,
        riderLoc?.updated_at ?? null,
        expiredRow.cnt,
        nowMs,
      );

      counts[classification.reason] = (counts[classification.reason] ?? 0) + 1;
      if (classification.reason !== 'NONE') {
        flagged.push({
          order_id: order.id,
          status: order.status,
          delay_reason: classification.reason,
          severity: classification.severity,
          summary: classification.summary,
        });
      }
    }

    return {
      evaluated_orders: activeOrders.length,
      breakdown: counts,
      delayed_orders: flagged,
      generated_at: new Date(nowMs).toISOString(),
    };
  }
}
