/**
 * Tomato Live Load Simulator (G2)
 * Creates 200 orders and 100 moving riders against a running server,
 * verifies zero double assignments, and prints throughput/latency stats.
 *
 * Usage:
 *   BASE_URL=http://localhost:4000 npm run simulate
 */
import crypto from 'node:crypto';

const BASE_URL = process.env.BASE_URL || 'http://localhost:4000';
const WEBHOOK_SECRET = process.env.PAYMENT_WEBHOOK_SECRET || 'whsec_aiopen_r2_test';
const NUM_RIDERS = Number.parseInt(process.env.SIM_RIDERS || '100', 10);
const NUM_ORDERS = Number.parseInt(process.env.SIM_ORDERS || '200', 10);
const NUM_RESTAURANTS = Number.parseInt(process.env.SIM_RESTAURANTS || '15', 10);
const NUM_CUSTOMERS = Number.parseInt(process.env.SIM_CUSTOMERS || '40', 10);
const RIDER_CAPACITY = Number.parseInt(process.env.SIM_RIDER_CAPACITY || '2', 10);

function signBody(rawBody: string): string {
  const ts = Math.floor(Date.now() / 1000);
  const sig = crypto.createHmac('sha256', WEBHOOK_SECRET).update(`${ts}.${rawBody}`).digest('hex');
  return `t=${ts},v1=${sig}`;
}

async function apiJson<T>(path: string, init: RequestInit = {}): Promise<{ status: number; data: T }> {
  const res = await fetch(`${BASE_URL}${path}`, {
    ...init,
    headers: {
      'Content-Type': 'application/json',
      ...(init.headers || {}),
    },
  });
  const data = (await res.json()) as T;
  return { status: res.status, data };
}

async function main() {
  console.log(`Starting Tomato Live simulator against ${BASE_URL}`);
  console.log(`Config: ${NUM_RIDERS} riders (cap=${RIDER_CAPACITY}), ${NUM_ORDERS} orders, ${NUM_RESTAURANTS} restaurants`);

  const startMs = Date.now();
  const actorsRes = await apiJson<{
    riders: Array<{ id: string; token: string; capacity: number }>;
    restaurants: Array<{ id: string; token: string }>;
    customers: Array<{ id: string; token: string }>;
  }>('/api/eval/actors', {
    method: 'POST',
    body: JSON.stringify({
      riders: NUM_RIDERS,
      restaurants: NUM_RESTAURANTS,
      customers: NUM_CUSTOMERS,
      near: { lat: 12.9716, lng: 77.5946 },
      rider_capacity: RIDER_CAPACITY,
    }),
  });

  if (actorsRes.status !== 201) {
    throw new Error(`Failed to provision actors: HTTP ${actorsRes.status}`);
  }

  const { riders, restaurants, customers } = actorsRes.data;
  const riderCoords = riders.map((_, i) => ({
    lat: 12.9716 + (Math.sin(i) * 0.015),
    lng: 77.5946 + (Math.cos(i) * 0.015),
  }));

  // 1. Move all 100 riders periodically
  const moveRiders = async () => {
    await Promise.all(
      riders.map((rider, i) => {
        riderCoords[i].lat += (Math.random() - 0.5) * 0.0008;
        riderCoords[i].lng += (Math.random() - 0.5) * 0.0008;
        return apiJson(`/api/riders/${rider.id}/location`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${rider.token}` },
          body: JSON.stringify({
            lat: riderCoords[i].lat,
            lng: riderCoords[i].lng,
            speed_kmh: 22 + Math.random() * 12,
          }),
        });
      }),
    );
  };

  await moveRiders();
  console.log(`Initial GPS pings sent for ${riders.length} riders.`);

  // 2. Create, pay, and mark READY 200 orders in batches
  const createdOrderIds: string[] = [];
  const batchSize = 20;
  for (let b = 0; b < NUM_ORDERS; b += batchSize) {
    const end = Math.min(NUM_ORDERS, b + batchSize);
    await Promise.all(
      Array.from({ length: end - b }, async (_, offset) => {
        const idx = b + offset;
        const customer = customers[idx % customers.length];
        const restaurant = restaurants[idx % restaurants.length];
        const total = 180 + (idx % 10) * 35;

        const orderRes = await apiJson<{ id: string }>('/api/orders', {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${customer.token}`,
            'Idempotency-Key': `sim-${startMs}-${idx}`,
          },
          body: JSON.stringify({
            restaurant_id: restaurant.id,
            total,
            pickup: { lat: 12.9716 + (idx % 5) * 0.002, lng: 77.5946 + (idx % 5) * 0.002 },
            dropoff: { lat: 12.985 + (idx % 7) * 0.002, lng: 77.605 + (idx % 7) * 0.002 },
          }),
        });

        const orderId = orderRes.data.id;
        createdOrderIds.push(orderId);

        const rawWebhook = JSON.stringify({
          id: `evt_sim_${startMs}_${idx}`,
          type: 'payment.succeeded',
          data: { order_id: orderId, amount: total },
        });
        await fetch(`${BASE_URL}/api/payments/webhook`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-Signature': signBody(rawWebhook) },
          body: rawWebhook,
        });

        await apiJson(`/api/orders/${orderId}/status`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${restaurant.token}` },
          body: JSON.stringify({ status: 'READY' }),
        });
      }),
    );

    // Riders poll & accept offers between batches
    await moveRiders();
    await acceptAllPendingOffers(riders);
  }

  // Final acceptance sweeps
  let assignedCount = 0;
  for (let round = 0; round < 5; round += 1) {
    await new Promise((r) => setTimeout(r, 600));
    const accepted = await acceptAllPendingOffers(riders);
    assignedCount += accepted;
  }

  const metrics = await apiJson<{
    total_assigned_orders: number;
    double_assignment_violations: number;
    dispatch: { total_offers_created: number; total_offers_accepted: number; total_batched_assignments: number };
    riders: { total_location_pings: number; online_count: number };
  }>('/api/ops/metrics');

  const elapsedSec = ((Date.now() - startMs) / 1000).toFixed(2);
  console.log('\n=== Simulation Summary ===');
  console.log(`Elapsed: ${elapsedSec}s`);
  console.log(`Orders created & marked READY: ${createdOrderIds.length}`);
  console.log(`Offers accepted during run: ${assignedCount}`);
  console.log(`Total assigned orders (server): ${metrics.data.total_assigned_orders}`);
  console.log(`Batched assignments (server): ${metrics.data.dispatch.total_batched_assignments}`);
  console.log(`Double assignment violations: ${metrics.data.double_assignment_violations}`);
  console.log(`Total GPS pings ingested: ${metrics.data.riders.total_location_pings}`);

  if (metrics.data.double_assignment_violations > 0) {
    console.error('FAIL: Double assignment detected!');
    process.exit(1);
  }
  console.log('PASS: Zero double assignment violations.');
}

async function acceptAllPendingOffers(riders: Array<{ id: string; token: string }>): Promise<number> {
  let accepted = 0;
  await Promise.all(
    riders.map(async (rider) => {
      const offersRes = await apiJson<{ offers: Array<{ offer_id: string; order_id: string }> }>(
        `/api/riders/${rider.id}/offers`,
        { headers: { Authorization: `Bearer ${rider.token}` } },
      );
      for (const offer of offersRes.data.offers || []) {
        const res = await apiJson(`/api/riders/${rider.id}/offers/${offer.offer_id}/accept`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${rider.token}` },
        });
        if (res.status === 200) accepted += 1;
      }
    }),
  );
  return accepted;
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
