import type { EtaInfo, LatLng, OrderStatus, RiderLocationSnapshot } from '../types.js';

const EARTH_RADIUS_KM = 6371;
const ROAD_DISTANCE_FACTOR = 1.35;
const DEFAULT_CITY_SPEED_KMH = 25;
const MIN_SPEED_KMH = 8;
const MAX_SPEED_KMH = 60;

export function toRadians(deg: number): number {
  return (deg * Math.PI) / 180;
}

export function haversineKm(a: LatLng, b: LatLng): number {
  const dLat = toRadians(b.lat - a.lat);
  const dLng = toRadians(b.lng - a.lng);
  const lat1 = toRadians(a.lat);
  const lat2 = toRadians(b.lat);

  const sinDLat = Math.sin(dLat / 2);
  const sinDLng = Math.sin(dLng / 2);
  const h = sinDLat * sinDLat + Math.cos(lat1) * Math.cos(lat2) * sinDLng * sinDLng;
  return 2 * EARTH_RADIUS_KM * Math.asin(Math.min(1, Math.sqrt(h)));
}

/**
 * Estimates road distance detour when batching a second order onto a rider's route.
 * Compares combined pickup->pickup->dropoff1->dropoff2 (and alternative dropoff order)
 * against the sum of individual trips.
 */
export function computeBatchDetourKm(
  existingPickup: LatLng,
  existingDropoff: LatLng,
  newPickup: LatLng,
  newDropoff: LatLng,
): number {
  const directExisting = haversineKm(existingPickup, existingDropoff);
  const directNew = haversineKm(newPickup, newDropoff);
  const pickupHop = haversineKm(existingPickup, newPickup);

  const routeA = pickupHop + haversineKm(newPickup, existingDropoff) + haversineKm(existingDropoff, newDropoff);
  const routeB = pickupHop + haversineKm(newPickup, newDropoff) + haversineKm(newDropoff, existingDropoff);
  const bestCombined = Math.min(routeA, routeB);

  return Math.max(0, bestCombined - Math.max(directExisting, directNew));
}

export function computeEta(
  status: OrderStatus,
  pickup: LatLng,
  dropoff: LatLng,
  riderLocation: RiderLocationSnapshot | null,
  nowMs: number = Date.now(),
): EtaInfo | null {
  const updatedAt = new Date(nowMs).toISOString();

  if (status === 'DELIVERED' || status === 'CANCELLED') {
    return {
      eta_seconds: 0,
      eta_minutes: 0,
      distance_km: 0,
      phase: 'COMPLETED',
      updated_at: updatedAt,
    };
  }

  const tripDistanceKm = haversineKm(pickup, dropoff) * ROAD_DISTANCE_FACTOR;

  if (status === 'PLACED' || status === 'ACCEPTED') {
    const prepBufferSec = status === 'PLACED' ? 18 * 60 : 12 * 60;
    const travelSec = (tripDistanceKm / DEFAULT_CITY_SPEED_KMH) * 3600;
    const etaSeconds = Math.max(60, Math.round(prepBufferSec + travelSec));
    return {
      eta_seconds: etaSeconds,
      eta_minutes: Math.ceil(etaSeconds / 60),
      distance_km: Number(tripDistanceKm.toFixed(2)),
      phase: 'AWAITING_PREPARATION',
      updated_at: updatedAt,
    };
  }

  const rawSpeed = riderLocation?.speed_kmh ?? DEFAULT_CITY_SPEED_KMH;
  const effectiveSpeed = Math.min(MAX_SPEED_KMH, Math.max(MIN_SPEED_KMH, rawSpeed || DEFAULT_CITY_SPEED_KMH));

  if (status === 'READY') {
    if (!riderLocation) {
      const travelSec = (tripDistanceKm / DEFAULT_CITY_SPEED_KMH) * 3600 + 240;
      const etaSeconds = Math.max(120, Math.round(travelSec));
      return {
        eta_seconds: etaSeconds,
        eta_minutes: Math.ceil(etaSeconds / 60),
        distance_km: Number(tripDistanceKm.toFixed(2)),
        phase: 'AWAITING_RIDER',
        updated_at: updatedAt,
      };
    }

    const toRestaurantKm = haversineKm(riderLocation, pickup) * ROAD_DISTANCE_FACTOR;
    const totalKm = toRestaurantKm + tripDistanceKm;
    const pickupHandoffSec = 90;
    const etaSeconds = Math.max(60, Math.round((totalKm / effectiveSpeed) * 3600 + pickupHandoffSec));
    return {
      eta_seconds: etaSeconds,
      eta_minutes: Math.ceil(etaSeconds / 60),
      distance_km: Number(totalKm.toFixed(2)),
      phase: 'TO_RESTAURANT',
      updated_at: updatedAt,
    };
  }

  // PICKED_UP
  const remainingKm = riderLocation
    ? haversineKm(riderLocation, dropoff) * ROAD_DISTANCE_FACTOR
    : tripDistanceKm;
  const etaSeconds = Math.max(30, Math.round((remainingKm / effectiveSpeed) * 3600));
  return {
    eta_seconds: etaSeconds,
    eta_minutes: Math.ceil(etaSeconds / 60),
    distance_km: Number(remainingKm.toFixed(2)),
    phase: 'TO_CUSTOMER',
    updated_at: updatedAt,
  };
}
