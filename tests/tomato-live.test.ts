import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import { createTomatoApp, type TomatoAppContext } from '../src/app.js';
import { loadConfig } from '../src/config.js';
import { computeWebhookSignature } from '../src/utils/crypto.js';

const WEBHOOK_SECRET = 'whsec_aiopen_r2_test';

function signWebhook(bodyObj: Record<string, unknown>, timestampSeconds = Math.floor(Date.now() / 1000)) {
  const rawBody = JSON.stringify(bodyObj);
  const v1 = computeWebhookSignature(WEBHOOK_SECRET, timestampSeconds, rawBody);
  return {
    rawBody,
    header: `t=${timestampSeconds},v1=${v1}`,
  };
}

async function waitFor<T>(fn: () => Promise<T | null | undefined>, timeoutMs = 4000, intervalMs = 50): Promise<T> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const res = await fn();
    if (res !== null && res !== undefined) return res;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  throw new Error(`waitFor timed out after ${timeoutMs}ms`);
}

describe('Tomato Live Backend — Full Integration Suite', () => {
  let ctx: TomatoAppContext;

  beforeAll(() => {
    const config = loadConfig({
      databasePath: ':memory:',
      nodeEnv: 'test',
      enableEvalHooks: true,
      paymentWebhookSecret: WEBHOOK_SECRET,
      offerTtlSeconds: 30,
      riderOfflineSeconds: 60,
      dispatchSweepIntervalMs: 100,
    });
    ctx = createTomatoApp(config);
    ctx.dispatchQueue.start();
  });

  afterAll(() => {
    ctx.close();
  });

  it('serves health, landing page, openapi.json, and /docs', async () => {
    const health = await request(ctx.app).get('/health');
    expect(health.status).toBe(200);
    expect(health.body.status).toBe('ok');

    const landing = await request(ctx.app).get('/');
    expect(landing.status).toBe(200);
    expect(landing.text).toContain('Tomato');

    const spec = await request(ctx.app).get('/openapi.json');
    expect(spec.status).toBe(200);
    expect(spec.body.openapi).toBe('3.1.0');
    expect(spec.body.paths['/api/orders']).toBeDefined();

    const docs = await request(ctx.app).get('/docs');
    expect(docs.status).toBe(200);
    expect(docs.text).toContain('swagger-ui');
  });

  it('enforces auth, roles, and consistent error format', async () => {
    const unauth = await request(ctx.app).get('/api/orders');
    expect(unauth.status).toBe(401);
    expect(unauth.body.error.code).toBe('UNAUTHORIZED');

    const badLogin = await request(ctx.app)
      .post('/api/auth/login')
      .send({ email: 'missing@tomato.live', password: 'wrong' });
    expect(badLogin.status).toBe(401);
    expect(badLogin.body.error.code).toBe('INVALID_CREDENTIALS');

    const badReg = await request(ctx.app).post('/api/auth/register').send({ email: 'not-an-email' });
    expect(badReg.status).toBe(400);
    expect(badReg.body.error.code).toBe('VALIDATION_ERROR');
  });

  it('supports exact POST /api/eval/actors contract', async () => {
    const res = await request(ctx.app).post('/api/eval/actors').send({
      riders: 2,
      restaurants: 1,
      customers: 1,
      near: { lat: 12.9716, lng: 77.5946 },
      rider_capacity: 2,
    });

    expect(res.status).toBe(201);
    expect(res.body.riders).toHaveLength(2);
    expect(res.body.restaurants).toHaveLength(1);
    expect(res.body.customers).toHaveLength(1);
    expect(res.body.riders[0]).toMatchObject({ capacity: 2 });
    expect(res.body.riders[0].token).toBeTruthy();
  });

  it('creates orders idempotently and rejects conflicting Idempotency-Key reuse', async () => {
    const actors = (
      await request(ctx.app).post('/api/eval/actors').send({
        riders: 1,
        restaurants: 1,
        customers: 1,
        near: { lat: 12.9716, lng: 77.5946 },
        rider_capacity: 2,
      })
    ).body;

    const customer = actors.customers[0];
    const restaurant = actors.restaurants[0];

    const first = await request(ctx.app)
      .post('/api/orders')
      .set('Authorization', `Bearer ${customer.token}`)
      .set('Idempotency-Key', 'idem-test-001')
      .send({
        restaurant_id: restaurant.id,
        total: 420,
        pickup: { lat: 12.9716, lng: 77.5946 },
        dropoff: { lat: 12.9816, lng: 77.6046 },
      });

    expect(first.status).toBe(201);
    expect(first.body.id).toBeTruthy();
    expect(first.body.status).toBe('PLACED');
    expect(first.body.total).toBe(420);

    const replay = await request(ctx.app)
      .post('/api/orders')
      .set('Authorization', `Bearer ${customer.token}`)
      .set('Idempotency-Key', 'idem-test-001')
      .send({
        restaurant_id: restaurant.id,
        total: 420,
        pickup: { lat: 12.9716, lng: 77.5946 },
        dropoff: { lat: 12.9816, lng: 77.6046 },
      });

    expect(replay.status).toBe(200);
    expect(replay.headers['idempotency-replayed']).toBe('true');
    expect(replay.body.id).toBe(first.body.id);

    const conflict = await request(ctx.app)
      .post('/api/orders')
      .set('Authorization', `Bearer ${customer.token}`)
      .set('Idempotency-Key', 'idem-test-001')
      .send({
        restaurant_id: restaurant.id,
        total: 999,
      });

    expect(conflict.status).toBe(409);
    expect(conflict.body.error.code).toBe('IDEMPOTENCY_KEY_CONFLICT');
  });

  it('verifies payment webhooks, rejects forged/replayed events, gates ACCEPTED, and deduplicates', async () => {
    const actors = (
      await request(ctx.app).post('/api/eval/actors').send({
        riders: 1,
        restaurants: 1,
        customers: 1,
        near: { lat: 12.95, lng: 77.55 },
        rider_capacity: 2,
      })
    ).body;

    const order = (
      await request(ctx.app)
        .post('/api/orders')
        .set('Authorization', `Bearer ${actors.customers[0].token}`)
        .send({ restaurant_id: actors.restaurants[0].id, total: 350 })
    ).body;

    // Restaurant cannot ACCEPT before payment succeeds
    const prematureAccept = await request(ctx.app)
      .post(`/api/orders/${order.id}/status`)
      .set('Authorization', `Bearer ${actors.restaurants[0].token}`)
      .send({ status: 'ACCEPTED' });
    expect(prematureAccept.status).toBe(409);
    expect(prematureAccept.body.error.code).toBe('PAYMENT_REQUIRED');

    const payload = {
      id: 'evt_pay_001',
      type: 'payment.succeeded',
      data: { order_id: order.id, amount: 350 },
    };

    // Missing signature
    const missing = await request(ctx.app)
      .post('/api/payments/webhook')
      .set('Content-Type', 'application/json')
      .send(JSON.stringify(payload));
    expect(missing.status).toBe(401);

    // Forged signature
    const forged = await request(ctx.app)
      .post('/api/payments/webhook')
      .set('Content-Type', 'application/json')
      .set('X-Signature', `t=${Math.floor(Date.now() / 1000)},v1=${'a'.repeat(64)}`)
      .send(JSON.stringify(payload));
    expect(forged.status).toBe(401);
    expect(forged.body.error.code).toBe('INVALID_SIGNATURE');

    // Stale replay timestamp (10 minutes old)
    const stale = signWebhook(payload, Math.floor(Date.now() / 1000) - 600);
    const staleRes = await request(ctx.app)
      .post('/api/payments/webhook')
      .set('Content-Type', 'application/json')
      .set('X-Signature', stale.header)
      .send(stale.rawBody);
    expect(staleRes.status).toBe(401);
    expect(staleRes.body.error.code).toBe('STALE_WEBHOOK_TIMESTAMP');

    // Valid signed webhook
    const valid = signWebhook(payload);
    const ok = await request(ctx.app)
      .post('/api/payments/webhook')
      .set('Content-Type', 'application/json')
      .set('X-Signature', valid.header)
      .send(valid.rawBody);
    expect(ok.status).toBe(200);
    expect(ok.body.duplicate).toBe(false);
    expect(ok.body.order_status).toBe('ACCEPTED');
    expect(ok.body.payment_status).toBe('SUCCEEDED');

    // Duplicate event idempotently ignored
    const dup = await request(ctx.app)
      .post('/api/payments/webhook')
      .set('Content-Type', 'application/json')
      .set('X-Signature', valid.header)
      .send(valid.rawBody);
    expect(dup.status).toBe(200);
    expect(dup.body.duplicate).toBe(true);
  });

  it('rejects illegal state machine transitions', async () => {
    const actors = (
      await request(ctx.app).post('/api/eval/actors').send({
        riders: 1,
        restaurants: 1,
        customers: 1,
        near: { lat: 12.91, lng: 77.51 },
      })
    ).body;

    const order = (
      await request(ctx.app)
        .post('/api/orders')
        .set('Authorization', `Bearer ${actors.customers[0].token}`)
        .send({ restaurant_id: actors.restaurants[0].id, total: 200 })
    ).body;

    const illegal = await request(ctx.app)
      .post(`/api/orders/${order.id}/status`)
      .set('Authorization', `Bearer ${actors.restaurants[0].token}`)
      .send({ status: 'DELIVERED' });
    expect(illegal.status).toBe(409);
    expect(illegal.body.error.code).toBe('INVALID_STATE_TRANSITION');
  });

  it('marks riders offline after 60 seconds without location pings', async () => {
    const actors = (
      await request(ctx.app).post('/api/eval/actors').send({
        riders: 1,
        restaurants: 0,
        customers: 0,
        near: { lat: 12.9, lng: 77.6 },
      })
    ).body;

    const rider = actors.riders[0];
    const staleTimeMs = Date.now() - 65_000;

    const ping = await request(ctx.app)
      .post(`/api/riders/${rider.id}/location`)
      .set('Authorization', `Bearer ${rider.token}`)
      .send({ lat: 12.9, lng: 77.6, timestamp_ms: staleTimeMs });
    expect(ping.status).toBe(200);

    const loc = await request(ctx.app)
      .get(`/api/riders/${rider.id}/location`)
      .set('Authorization', `Bearer ${rider.token}`);
    expect(loc.status).toBe(200);
    expect(loc.body.online).toBe(false);
  });

  it('dispatches asynchronously, handles timeout + late accept, and rolls to next rider', async () => {
    const actors = (
      await request(ctx.app).post('/api/eval/actors').send({
        riders: 2,
        restaurants: 1,
        customers: 1,
        near: { lat: 12.8, lng: 77.8 },
        rider_capacity: 2,
      })
    ).body;

    const restaurant = actors.restaurants[0];
    const customer = actors.customers[0];
    const [riderA, riderB] = actors.riders;

    // Place riderA very close and riderB slightly farther away
    await request(ctx.app)
      .post(`/api/riders/${riderA.id}/location`)
      .set('Authorization', `Bearer ${riderA.token}`)
      .send({ lat: 12.8001, lng: 77.8001 });
    await request(ctx.app)
      .post(`/api/riders/${riderB.id}/location`)
      .set('Authorization', `Bearer ${riderB.token}`)
      .send({ lat: 12.804, lng: 77.804 });

    const order = (
      await request(ctx.app)
        .post('/api/orders')
        .set('Authorization', `Bearer ${customer.token}`)
        .send({
          restaurant_id: restaurant.id,
          total: 300,
          pickup: { lat: 12.8, lng: 77.8 },
          dropoff: { lat: 12.82, lng: 77.82 },
        })
    ).body;

    const payBody = { id: `evt_${order.id}`, type: 'payment.succeeded', data: { order_id: order.id, amount: 300 } };
    const sig = signWebhook(payBody);
    await request(ctx.app).post('/api/payments/webhook').set('Content-Type', 'application/json').set('X-Signature', sig.header).send(sig.rawBody);

    await request(ctx.app)
      .post(`/api/orders/${order.id}/status`)
      .set('Authorization', `Bearer ${restaurant.token}`)
      .send({ status: 'READY' });

    // Wait for async dispatch worker to offer to riderA
    const firstOffer = await waitFor(async () => {
      const r = await request(ctx.app).get(`/api/riders/${riderA.id}/offers`).set('Authorization', `Bearer ${riderA.token}`);
      return r.body.offers.find((o: { order_id: string }) => o.order_id === order.id);
    });
    expect(firstOffer.offer_id).toBeTruthy();

    // Simulate 30s timeout by backdating expires_at in DB
    ctx.database.db
      .prepare('UPDATE dispatch_offers SET expires_at = ? WHERE id = ?')
      .run(Date.now() - 1000, firstOffer.offer_id);

    // Late accept MUST be rejected with 409 OFFER_EXPIRED
    const lateAccept = await request(ctx.app)
      .post(`/api/riders/${riderA.id}/offers/${firstOffer.offer_id}/accept`)
      .set('Authorization', `Bearer ${riderA.token}`);
    expect(lateAccept.status).toBe(409);
    expect(lateAccept.body.error.code).toBe('OFFER_EXPIRED');

    // Sweeper should re-enqueue and offer to riderB
    const secondOffer = await waitFor(async () => {
      const r = await request(ctx.app).get(`/api/riders/${riderB.id}/offers`).set('Authorization', `Bearer ${riderB.token}`);
      return r.body.offers.find((o: { order_id: string }) => o.order_id === order.id);
    });
    expect(secondOffer.offer_id).not.toBe(firstOffer.offer_id);

    const acceptB = await request(ctx.app)
      .post(`/api/riders/${riderB.id}/offers/${secondOffer.offer_id}/accept`)
      .set('Authorization', `Bearer ${riderB.token}`);
    expect(acceptB.status).toBe(200);
    expect(acceptB.body.order.assigned_rider_id).toBe(riderB.id);
  });

  it('prevents double assignment under parallel accept races and enforces rider capacity', async () => {
    const actors = (
      await request(ctx.app).post('/api/eval/actors').send({
        riders: 2,
        restaurants: 1,
        customers: 1,
        near: { lat: 12.7, lng: 77.7 },
        rider_capacity: 1,
      })
    ).body;

    const restaurant = actors.restaurants[0];
    const customer = actors.customers[0];
    const [r1, r2] = actors.riders;

    // Order 1
    const o1 = (
      await request(ctx.app)
        .post('/api/orders')
        .set('Authorization', `Bearer ${customer.token}`)
        .send({ restaurant_id: restaurant.id, total: 250, pickup: { lat: 12.7, lng: 77.7 }, dropoff: { lat: 12.71, lng: 77.71 } })
    ).body;

    const sig1 = signWebhook({ id: `evt_${o1.id}`, type: 'payment.succeeded', data: { order_id: o1.id, amount: 250 } });
    await request(ctx.app).post('/api/payments/webhook').set('Content-Type', 'application/json').set('X-Signature', sig1.header).send(sig1.rawBody);
    await request(ctx.app).post(`/api/orders/${o1.id}/status`).set('Authorization', `Bearer ${restaurant.token}`).send({ status: 'READY' });

    // Create two competing PENDING offers for o1 directly to simulate race window
    const now = Date.now();
    ctx.database.db
      .prepare(
        `INSERT INTO dispatch_offers (id, order_id, rider_id, status, distance_km, expires_at, created_at)
         VALUES (?, ?, ?, 'PENDING', 0.2, ?, ?)`,
      )
      .run('off_race_1', o1.id, r1.id, now + 30000, now);
    ctx.database.db
      .prepare(
        `INSERT INTO dispatch_offers (id, order_id, rider_id, status, distance_km, expires_at, created_at)
         VALUES (?, ?, ?, 'PENDING', 0.2, ?, ?)`,
      )
      .run('off_race_2', o1.id, r2.id, now + 30000, now);

    // Fire both accepts concurrently
    const [res1, res2] = await Promise.all([
      request(ctx.app).post(`/api/riders/${r1.id}/offers/off_race_1/accept`).set('Authorization', `Bearer ${r1.token}`),
      request(ctx.app).post(`/api/riders/${r2.id}/offers/off_race_2/accept`).set('Authorization', `Bearer ${r2.token}`),
    ]);

    const statuses = [res1.status, res2.status].sort();
    expect(statuses).toEqual([200, 409]);

    // Winner rider (capacity = 1) tries to accept a second order — MUST be rejected with RIDER_AT_CAPACITY
    const winner = res1.status === 200 ? r1 : r2;
    const o2 = (
      await request(ctx.app)
        .post('/api/orders')
        .set('Authorization', `Bearer ${customer.token}`)
        .send({ restaurant_id: restaurant.id, total: 250, pickup: { lat: 12.7, lng: 77.7 }, dropoff: { lat: 12.71, lng: 77.71 } })
    ).body;
    const sig2 = signWebhook({ id: `evt_${o2.id}`, type: 'payment.succeeded', data: { order_id: o2.id, amount: 250 } });
    await request(ctx.app).post('/api/payments/webhook').set('Content-Type', 'application/json').set('X-Signature', sig2.header).send(sig2.rawBody);
    await request(ctx.app).post(`/api/orders/${o2.id}/status`).set('Authorization', `Bearer ${restaurant.token}`).send({ status: 'READY' });

    ctx.database.db
      .prepare(
        `INSERT INTO dispatch_offers (id, order_id, rider_id, status, distance_km, expires_at, created_at)
         VALUES (?, ?, ?, 'PENDING', 0.2, ?, ?)`,
      )
      .run('off_cap_test', o2.id, winner.id, now + 30000, now);

    const capRes = await request(ctx.app)
      .post(`/api/riders/${winner.id}/offers/off_cap_test/accept`)
      .set('Authorization', `Bearer ${winner.token}`);
    expect(capRes.status).toBe(409);
    expect(capRes.body.error.code).toBe('RIDER_AT_CAPACITY');
  });

  it('answers AI support questions strictly grounded in real order data with tool calls', async () => {
    const actors = (
      await request(ctx.app).post('/api/eval/actors').send({
        riders: 1,
        restaurants: 1,
        customers: 1,
        near: { lat: 12.6, lng: 77.6 },
      })
    ).body;

    const order = (
      await request(ctx.app)
        .post('/api/orders')
        .set('Authorization', `Bearer ${actors.customers[0].token}`)
        .send({ restaurant_id: actors.restaurants[0].id, total: 510 })
    ).body;

    const ask = await request(ctx.app)
      .post('/api/support/ask')
      .set('Authorization', `Bearer ${actors.customers[0].token}`)
      .send({ order_id: order.id, question: 'Where is my order and why is it late?' });

    expect(ask.status).toBe(200);
    expect(ask.body.grounded).toBe(true);
    expect(ask.body.order_status).toBe('PLACED');
    expect(ask.body.delay_classification.reason).toBe('PAYMENT_PENDING');
    expect(ask.body.answer).toContain('PLACED');
    expect(ask.body.tool_calls.map((t: { tool: string }) => t.tool)).toEqual([
      'get_order_status',
      'get_order_timeline',
      'get_rider_location',
      'get_dispatch_history',
      'classify_delay_reason',
    ]);
  });

  it('reports zero double assignment violations in /api/ops/metrics', async () => {
    const metrics = await request(ctx.app).get('/api/ops/metrics');
    expect(metrics.status).toBe(200);
    expect(metrics.body.double_assignment_violations).toBe(0);
  });
});
