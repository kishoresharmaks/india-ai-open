export type UserRole = 'customer' | 'restaurant' | 'rider' | 'admin';

export type OrderStatus =
  | 'PLACED'
  | 'ACCEPTED'
  | 'READY'
  | 'PICKED_UP'
  | 'DELIVERED'
  | 'CANCELLED';

export type PaymentStatus = 'PENDING' | 'SUCCEEDED' | 'FAILED';

export type OfferStatus = 'PENDING' | 'ACCEPTED' | 'REJECTED' | 'EXPIRED' | 'CANCELLED';

export type DelayReason =
  | 'NONE'
  | 'PAYMENT_PENDING'
  | 'KITCHEN_PREP_DELAY'
  | 'DISPATCH_TIMEOUT_NO_RIDER'
  | 'RIDER_OFFLINE'
  | 'TRAFFIC_OR_LONG_DISTANCE'
  | 'ORDER_CANCELLED'
  | 'UNKNOWN';

export interface LatLng {
  lat: number;
  lng: number;
}

export interface JwtPayload {
  sub: string;
  role: UserRole;
  email: string;
  name: string;
  iat?: number;
  exp?: number;
}

export interface UserRecord {
  id: string;
  email: string;
  password_hash: string;
  name: string;
  role: UserRole;
  capacity: number;
  lat: number | null;
  lng: number | null;
  created_at: number;
}

export interface OrderItem {
  name: string;
  quantity: number;
  unit_price: number;
}

export interface OrderRecord {
  id: string;
  customer_id: string;
  restaurant_id: string;
  assigned_rider_id: string | null;
  status: OrderStatus;
  payment_status: PaymentStatus;
  total: number;
  subtotal: number;
  surge_multiplier: number;
  surge_fee: number;
  items_json: string;
  pickup_lat: number;
  pickup_lng: number;
  dropoff_lat: number;
  dropoff_lng: number;
  batched_with_order_id: string | null;
  idempotency_key: string | null;
  idempotency_hash: string | null;
  dispatch_attempts: number;
  cancel_reason: string | null;
  notes: string | null;
  placed_at: number;
  accepted_at: number | null;
  ready_at: number | null;
  assigned_at: number | null;
  picked_up_at: number | null;
  delivered_at: number | null;
  cancelled_at: number | null;
  updated_at: number;
}

export interface OrderResponse {
  id: string;
  status: OrderStatus;
  total: number;
  subtotal: number;
  surge_multiplier: number;
  surge_fee: number;
  payment_status: PaymentStatus;
  customer_id: string;
  restaurant_id: string;
  assigned_rider_id: string | null;
  batched_with_order_id: string | null;
  items: OrderItem[];
  pickup: LatLng;
  dropoff: LatLng;
  dispatch_attempts: number;
  cancel_reason: string | null;
  notes: string | null;
  eta: EtaInfo | null;
  rider_location: RiderLocationSnapshot | null;
  timestamps: {
    placed_at: string;
    accepted_at: string | null;
    ready_at: string | null;
    assigned_at: string | null;
    picked_up_at: string | null;
    delivered_at: string | null;
    cancelled_at: string | null;
    updated_at: string;
  };
}

export interface OrderEventRecord {
  id: number;
  order_id: string;
  event_type: string;
  from_status: string | null;
  to_status: string | null;
  actor_id: string | null;
  actor_role: string | null;
  metadata_json: string | null;
  created_at: number;
}

export interface DispatchOfferRecord {
  id: string;
  order_id: string;
  rider_id: string;
  status: OfferStatus;
  distance_km: number;
  surge_multiplier: number;
  batched_with_order_id: string | null;
  attempt_number: number;
  created_at: number;
  expires_at: number;
  responded_at: number | null;
}

export interface RiderLocationSnapshot {
  rider_id: string;
  lat: number;
  lng: number;
  heading: number | null;
  speed_kmh: number | null;
  updated_at: number;
  online: boolean;
}

export interface EtaInfo {
  eta_seconds: number;
  eta_minutes: number;
  distance_km: number;
  phase: 'TO_RESTAURANT' | 'TO_CUSTOMER' | 'AWAITING_RIDER' | 'AWAITING_PREPARATION' | 'COMPLETED';
  updated_at: string;
}

export interface TrackingEvent {
  type:
    | 'snapshot'
    | 'status.changed'
    | 'order.assigned'
    | 'rider.location'
    | 'eta.updated'
    | 'offer.created'
    | 'heartbeat';
  order_id: string;
  timestamp: string;
  data: Record<string, unknown>;
}
