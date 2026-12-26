import { AppError } from '../errors.js';
import type { OrderItem, OrderRecord, OrderResponse, OrderStatus, RiderLocationSnapshot, UserRole } from '../types.js';
import { computeEta } from '../utils/geo.js';

export const ALLOWED_TRANSITIONS: Record<OrderStatus, OrderStatus[]> = {
  PLACED: ['ACCEPTED', 'CANCELLED'],
  ACCEPTED: ['READY', 'CANCELLED'],
  READY: ['PICKED_UP', 'CANCELLED'],
  PICKED_UP: ['DELIVERED'],
  DELIVERED: [],
  CANCELLED: [],
};

export function isLegalTransition(from: OrderStatus, to: OrderStatus): boolean {
  return ALLOWED_TRANSITIONS[from].includes(to);
}

export function validateTransitionPermission(
  order: OrderRecord,
  toStatus: OrderStatus,
  actorId: string,
  actorRole: UserRole,
  options: { isPaymentWebhook?: boolean } = {},
): void {
  if (!isLegalTransition(order.status, toStatus)) {
    throw new AppError(
      409,
      'INVALID_STATE_TRANSITION',
      `Cannot transition order from '${order.status}' to '${toStatus}'. Allowed: ${ALLOWED_TRANSITIONS[order.status].join(', ') || 'none'}`,
      { from: order.status, to: toStatus, allowed: ALLOWED_TRANSITIONS[order.status] },
    );
  }

  // Payment gate: order cannot move to ACCEPTED unless payment succeeded
  if (order.status === 'PLACED' && toStatus === 'ACCEPTED' && !options.isPaymentWebhook) {
    if (order.payment_status !== 'SUCCEEDED') {
      throw new AppError(
        409,
        'PAYMENT_REQUIRED',
        'Order cannot be accepted until payment succeeds',
        { payment_status: order.payment_status },
      );
    }
  }

  if (actorRole === 'admin' || options.isPaymentWebhook) {
    return;
  }

  if (toStatus === 'ACCEPTED' || toStatus === 'READY') {
    if (actorRole !== 'restaurant' || order.restaurant_id !== actorId) {
      throw new AppError(
        403,
        'FORBIDDEN',
        `Only the order's restaurant or an admin can transition order to '${toStatus}'`,
      );
    }
    return;
  }

  if (toStatus === 'PICKED_UP' || toStatus === 'DELIVERED') {
    if (actorRole !== 'rider' || order.assigned_rider_id !== actorId) {
      throw new AppError(
        403,
        'FORBIDDEN',
        `Only the assigned rider or an admin can transition order to '${toStatus}'`,
      );
    }
    return;
  }

  if (toStatus === 'CANCELLED') {
    if (actorRole === 'customer') {
      if (order.customer_id !== actorId) {
        throw new AppError(403, 'FORBIDDEN', 'Customers can only cancel their own orders');
      }
      if (order.status !== 'PLACED' && order.status !== 'ACCEPTED') {
        throw new AppError(
          409,
          'INVALID_STATE_TRANSITION',
          'Customers cannot cancel an order once it is READY or in transit',
        );
      }
      return;
    }
    if (actorRole === 'restaurant') {
      if (order.restaurant_id !== actorId) {
        throw new AppError(403, 'FORBIDDEN', 'Restaurants can only cancel their own orders');
      }
      return;
    }
    throw new AppError(403, 'FORBIDDEN', 'Riders cannot cancel orders');
  }
}

export function formatOrderResponse(
  order: OrderRecord,
  riderLocation: RiderLocationSnapshot | null = null,
): OrderResponse {
  let items: OrderItem[] = [];
  try {
    items = JSON.parse(order.items_json) as OrderItem[];
  } catch {
    items = [];
  }

  const pickup = { lat: order.pickup_lat, lng: order.pickup_lng };
  const dropoff = { lat: order.dropoff_lat, lng: order.dropoff_lng };
  const eta = computeEta(order.status, pickup, dropoff, riderLocation);

  return {
    id: order.id,
    status: order.status,
    total: Number(order.total.toFixed(2)),
    subtotal: Number(order.subtotal.toFixed(2)),
    surge_multiplier: order.surge_multiplier,
    surge_fee: Number(order.surge_fee.toFixed(2)),
    payment_status: order.payment_status,
    customer_id: order.customer_id,
    restaurant_id: order.restaurant_id,
    assigned_rider_id: order.assigned_rider_id,
    batched_with_order_id: order.batched_with_order_id,
    items,
    pickup,
    dropoff,
    dispatch_attempts: order.dispatch_attempts,
    cancel_reason: order.cancel_reason,
    notes: order.notes,
    eta,
    rider_location: riderLocation,
    timestamps: {
      placed_at: new Date(order.placed_at).toISOString(),
      accepted_at: order.accepted_at ? new Date(order.accepted_at).toISOString() : null,
      ready_at: order.ready_at ? new Date(order.ready_at).toISOString() : null,
      assigned_at: order.assigned_at ? new Date(order.assigned_at).toISOString() : null,
      picked_up_at: order.picked_up_at ? new Date(order.picked_up_at).toISOString() : null,
      delivered_at: order.delivered_at ? new Date(order.delivered_at).toISOString() : null,
      cancelled_at: order.cancelled_at ? new Date(order.cancelled_at).toISOString() : null,
      updated_at: new Date(order.updated_at).toISOString(),
    },
  };
}
