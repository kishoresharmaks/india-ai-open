export function buildOpenApiSpec() {
  return {
    openapi: '3.1.0',
    info: {
      title: 'Tomato Live — Order Dispatch & Live Tracking API',
      version: '1.0.0',
      description:
        'High-concurrency backend for food order lifecycle, HMAC-signed payment webhooks, spatial rider location ingestion, async double-assignment-safe dispatch worker (with route batching & surge awareness), SSE live tracking with ETA, and grounded tool-calling AI support.',
    },
    servers: [{ url: '/', description: 'Current server' }],
    components: {
      securitySchemes: {
        bearerAuth: {
          type: 'http',
          scheme: 'bearer',
          bearerFormat: 'JWT',
        },
      },
      schemas: {
        ErrorResponse: {
          type: 'object',
          properties: {
            error: {
              type: 'object',
              properties: {
                code: { type: 'string' },
                message: { type: 'string' },
                details: {},
                requestId: { type: 'string' },
              },
              required: ['code', 'message'],
            },
          },
        },
        Order: {
          type: 'object',
          properties: {
            id: { type: 'string' },
            status: {
              type: 'string',
              enum: ['PLACED', 'ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED', 'CANCELLED'],
            },
            total: { type: 'number' },
            subtotal: { type: 'number' },
            surge_multiplier: { type: 'number' },
            surge_fee: { type: 'number' },
            payment_status: { type: 'string', enum: ['PENDING', 'SUCCEEDED', 'FAILED'] },
            customer_id: { type: 'string' },
            restaurant_id: { type: 'string' },
            assigned_rider_id: { type: ['string', 'null'] },
            batched_with_order_id: { type: ['string', 'null'] },
            pickup: { type: 'object', properties: { lat: { type: 'number' }, lng: { type: 'number' } } },
            dropoff: { type: 'object', properties: { lat: { type: 'number' }, lng: { type: 'number' } } },
            eta: { type: ['object', 'null'] },
          },
          required: ['id', 'status', 'total'],
        },
      },
    },
    paths: {
      '/health': {
        get: {
          tags: ['Ops'],
          summary: 'Liveness probe',
          responses: { '200': { description: 'Service is healthy' } },
        },
      },
      '/api/auth/register': {
        post: {
          tags: ['Auth'],
          summary: 'Register a new user (customer, restaurant, rider, or admin)',
          requestBody: {
            required: true,
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  required: ['email', 'password', 'name'],
                  properties: {
                    email: { type: 'string', format: 'email' },
                    password: { type: 'string', minLength: 6 },
                    name: { type: 'string' },
                    role: { type: 'string', enum: ['customer', 'restaurant', 'rider', 'admin'] },
                    capacity: { type: 'integer', minimum: 1, maximum: 10 },
                    lat: { type: 'number' },
                    lng: { type: 'number' },
                  },
                },
              },
            },
          },
          responses: { '201': { description: 'User created with JWT token' } },
        },
      },
      '/api/auth/login': {
        post: {
          tags: ['Auth'],
          summary: 'Authenticate and receive JWT token',
          requestBody: {
            required: true,
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  required: ['email', 'password'],
                  properties: {
                    email: { type: 'string', format: 'email' },
                    password: { type: 'string' },
                  },
                },
              },
            },
          },
          responses: { '200': { description: 'Authenticated with JWT token' } },
        },
      },
      '/api/orders': {
        get: {
          tags: ['Orders'],
          summary: 'List orders visible to the authenticated user',
          security: [{ bearerAuth: [] }],
          responses: { '200': { description: 'List of orders' } },
        },
        post: {
          tags: ['Orders'],
          summary: 'Create an order idempotently using Idempotency-Key header',
          security: [{ bearerAuth: [] }],
          parameters: [
            {
              name: 'Idempotency-Key',
              in: 'header',
              required: false,
              schema: { type: 'string' },
              description: 'Prevents duplicate order creation on retries',
            },
          ],
          requestBody: {
            required: true,
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  required: ['restaurant_id'],
                  properties: {
                    restaurant_id: { type: 'string' },
                    total: { type: 'number' },
                    items: {
                      type: 'array',
                      items: {
                        type: 'object',
                        properties: {
                          name: { type: 'string' },
                          quantity: { type: 'integer' },
                          unit_price: { type: 'number' },
                        },
                      },
                    },
                    pickup: { type: 'object', properties: { lat: { type: 'number' }, lng: { type: 'number' } } },
                    dropoff: { type: 'object', properties: { lat: { type: 'number' }, lng: { type: 'number' } } },
                    notes: { type: 'string' },
                  },
                },
              },
            },
          },
          responses: {
            '201': { description: 'Order created' },
            '200': { description: 'Idempotent replay of existing order' },
            '409': { description: 'Idempotency key reused with conflicting payload' },
          },
        },
      },
      '/api/orders/{id}': {
        get: {
          tags: ['Orders'],
          summary: 'Get order details including status, total, rider location, and ETA',
          security: [{ bearerAuth: [] }],
          parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
          responses: { '200': { description: 'Order JSON' }, '404': { description: 'Not found' } },
        },
      },
      '/api/orders/{id}/status': {
        post: {
          tags: ['Orders'],
          summary: 'Transition order state (triggers async dispatch queue on READY)',
          security: [{ bearerAuth: [] }],
          parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
          requestBody: {
            required: true,
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  required: ['status'],
                  properties: {
                    status: {
                      type: 'string',
                      enum: ['PLACED', 'ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED', 'CANCELLED'],
                    },
                    reason: { type: 'string' },
                  },
                },
              },
            },
          },
          responses: {
            '200': { description: 'Updated order' },
            '409': { description: 'Illegal transition or payment required' },
          },
        },
      },
      '/api/orders/{id}/track': {
        get: {
          tags: ['Realtime Tracking'],
          summary: 'Subscribe to live SSE stream of order status, rider location, and ETA updates',
          security: [{ bearerAuth: [] }],
          parameters: [
            { name: 'id', in: 'path', required: true, schema: { type: 'string' } },
            { name: 'token', in: 'query', required: false, schema: { type: 'string' }, description: 'Optional JWT for EventSource clients' },
          ],
          responses: {
            '200': {
              description: 'text/event-stream emitting snapshot, status.changed, order.assigned, rider.location, eta.updated, heartbeat',
            },
          },
        },
      },
      '/api/riders/{id}/location': {
        post: {
          tags: ['Riders'],
          summary: 'Ingest high-frequency rider GPS location ping (expected ~every 5s)',
          security: [{ bearerAuth: [] }],
          parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
          requestBody: {
            required: true,
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  required: ['lat', 'lng'],
                  properties: {
                    lat: { type: 'number' },
                    lng: { type: 'number' },
                    heading: { type: 'number' },
                    speed_kmh: { type: 'number' },
                  },
                },
              },
            },
          },
          responses: { '200': { description: 'Location updated and broadcast to active order trackers' } },
        },
      },
      '/api/riders/{id}/offers': {
        get: {
          tags: ['Riders'],
          summary: 'List active non-expired dispatch offers for a rider',
          security: [{ bearerAuth: [] }],
          parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
          responses: { '200': { description: '{ offers: [{ offer_id, order_id, ... }] }' } },
        },
      },
      '/api/riders/{id}/offers/{offerId}/accept': {
        post: {
          tags: ['Riders'],
          summary: 'Atomically accept a dispatch offer (enforces TTL, capacity, and zero double assignment)',
          security: [{ bearerAuth: [] }],
          parameters: [
            { name: 'id', in: 'path', required: true, schema: { type: 'string' } },
            { name: 'offerId', in: 'path', required: true, schema: { type: 'string' } },
          ],
          responses: {
            '200': { description: 'Offer accepted and order assigned' },
            '409': { description: 'Offer expired, order already assigned, or rider at capacity' },
          },
        },
      },
      '/api/riders/{id}/offers/{offerId}/reject': {
        post: {
          tags: ['Riders'],
          summary: 'Reject a dispatch offer (immediately re-enqueues order to next rider)',
          security: [{ bearerAuth: [] }],
          parameters: [
            { name: 'id', in: 'path', required: true, schema: { type: 'string' } },
            { name: 'offerId', in: 'path', required: true, schema: { type: 'string' } },
          ],
          responses: { '200': { description: 'Offer rejected' } },
        },
      },
      '/api/payments/webhook': {
        post: {
          tags: ['Payments'],
          summary: 'HMAC-SHA256 signed payment webhook with replay protection and idempotency',
          parameters: [
            {
              name: 'X-Signature',
              in: 'header',
              required: true,
              schema: { type: 'string' },
              description: 't=<unix seconds>,v1=<hex HMAC-SHA256(secret, "<t>.<raw body>")>',
            },
          ],
          requestBody: {
            required: true,
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  required: ['id', 'type', 'data'],
                  properties: {
                    id: { type: 'string' },
                    type: { type: 'string', example: 'payment.succeeded' },
                    data: {
                      type: 'object',
                      properties: { order_id: { type: 'string' }, amount: { type: 'number' } },
                    },
                  },
                },
              },
            },
          },
          responses: {
            '200': { description: 'Webhook accepted (or safely deduplicated)' },
            '401': { description: 'Missing, malformed, stale, or forged signature' },
          },
        },
      },
      '/api/support/ask': {
        post: {
          tags: ['AI Support'],
          summary: 'Grounded tool-calling support agent answering from live order data',
          security: [{ bearerAuth: [] }],
          requestBody: {
            required: true,
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  required: ['order_id', 'question'],
                  properties: {
                    order_id: { type: 'string' },
                    question: { type: 'string', example: 'Where is my order and why is it late?' },
                  },
                },
              },
            },
          },
          responses: { '200': { description: 'Grounded answer with tool call trace and delay classification' } },
        },
      },
      '/api/ops/metrics': {
        get: {
          tags: ['Ops'],
          summary: 'Live operational metrics, queue depth, surge info, and double-assignment invariant check',
          responses: { '200': { description: 'Metrics JSON' } },
        },
      },
      '/api/ops/delays': {
        get: {
          tags: ['Ops'],
          summary: 'Aggregated delay reason classifications across active orders',
          security: [{ bearerAuth: [] }],
          responses: { '200': { description: 'Delay breakdown JSON' } },
        },
      },
      '/api/ops/surge': {
        get: {
          tags: ['Ops'],
          summary: 'Current demand/supply surge multiplier',
          responses: { '200': { description: 'Surge JSON' } },
        },
      },
      '/api/eval/actors': {
        post: {
          tags: ['Eval'],
          summary: 'Provision test riders, restaurants, and customers (requires ENABLE_EVAL_HOOKS=true)',
          requestBody: {
            required: true,
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  properties: {
                    riders: { type: 'integer' },
                    restaurants: { type: 'integer' },
                    customers: { type: 'integer' },
                    near: { type: 'object', properties: { lat: { type: 'number' }, lng: { type: 'number' } } },
                    rider_capacity: { type: 'integer' },
                  },
                },
              },
            },
          },
          responses: { '201': { description: 'Provisioned actor IDs and JWT tokens' } },
        },
      },
    },
  };
}

export function renderSwaggerUiHtml(): string {
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>Tomato Live API Docs</title>
  <link rel="stylesheet" href="https://unpkg.com/swagger-ui-dist@5.17.14/swagger-ui.css" />
</head>
<body>
  <div id="swagger-ui"></div>
  <script src="https://unpkg.com/swagger-ui-dist@5.17.14/swagger-ui-bundle.js"></script>
  <script>
    window.ui = SwaggerUIBundle({
      url: '/openapi.json',
      dom_id: '#swagger-ui',
      deepLinking: true,
      persistAuthorization: true
    });
  </script>
</body>
</html>`;
}

export function renderLandingPageHtml(): string {
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>Tomato Live — Order Dispatch & Live Tracking Backend</title>
  <style>
    :root { --bg:#0d0f12; --card:#15181e; --border:#252a34; --text:#f3f4f6; --muted:#9ca3af; --accent:#ff4d2e; --ok:#22c55e; }
    * { box-sizing: border-box; margin: 0; padding: 0; }
    body { font-family: ui-sans-serif, system-ui, -apple-system, sans-serif; background: var(--bg); color: var(--text); line-height: 1.5; padding: 40px 20px; }
    .wrap { max-width: 960px; margin: 0 auto; }
    header { display: flex; justify-content: space-between; align-items: center; flex-wrap: wrap; gap: 16px; margin-bottom: 32px; }
    h1 { font-size: 28px; font-weight: 700; letter-spacing: -0.02em; }
    h1 span { color: var(--accent); }
    .badge { display: inline-flex; align-items: center; gap: 8px; padding: 6px 12px; border-radius: 999px; background: rgba(34,197,94,.12); color: var(--ok); font-size: 13px; font-weight: 600; border: 1px solid rgba(34,197,94,.3); }
    .dot { width: 8px; height: 8px; border-radius: 50%; background: var(--ok); }
    .cta { display: inline-flex; gap: 12px; margin-bottom: 28px; flex-wrap: wrap; }
    .btn { padding: 10px 18px; border-radius: 8px; text-decoration: none; font-weight: 600; font-size: 14px; border: 1px solid var(--border); color: var(--text); background: var(--card); }
    .btn.primary { background: var(--accent); border-color: var(--accent); color: #fff; }
    .grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(220px, 1fr)); gap: 14px; margin-bottom: 28px; }
    .card { background: var(--card); border: 1px solid var(--border); border-radius: 12px; padding: 18px; }
    .label { color: var(--muted); font-size: 12px; text-transform: uppercase; letter-spacing: 0.06em; }
    .val { font-size: 26px; font-weight: 700; margin-top: 6px; }
    .endpoints { background: var(--card); border: 1px solid var(--border); border-radius: 12px; padding: 20px; }
    .ep { display: flex; gap: 12px; padding: 8px 0; border-bottom: 1px solid var(--border); font-family: ui-monospace, SFMono-Regular, monospace; font-size: 13px; }
    .ep:last-child { border-bottom: 0; }
    .m { font-weight: 700; min-width: 48px; color: var(--accent); }
    .d { color: var(--muted); font-family: ui-sans-serif, system-ui, sans-serif; margin-left: auto; }
  </style>
</head>
<body>
  <div class="wrap">
    <header>
      <div>
        <h1><span>Tomato</span> Live</h1>
        <p style="color:var(--muted);margin-top:4px;">Order dispatch, spatial rider tracking, signed webhooks &amp; grounded AI support backend</p>
      </div>
      <div class="badge"><span class="dot"></span> API Operational</div>
    </header>
    <div class="cta">
      <a class="btn primary" href="/docs">OpenAPI Docs (/docs)</a>
      <a class="btn" href="/openapi.json">OpenAPI JSON</a>
      <a class="btn" href="/api/ops/metrics">Live Metrics JSON</a>
      <a class="btn" href="/health">Health Check</a>
    </div>
    <div class="grid" id="metrics">
      <div class="card"><div class="label">Online Riders</div><div class="val" id="m-riders">-</div></div>
      <div class="card"><div class="label">Assigned Orders</div><div class="val" id="m-assigned">-</div></div>
      <div class="card"><div class="label">Double Assignments</div><div class="val" id="m-violations" style="color:var(--ok)">0</div></div>
      <div class="card"><div class="label">Surge Multiplier</div><div class="val" id="m-surge">1.0x</div></div>
      <div class="card"><div class="label">Batched Assignments</div><div class="val" id="m-batched">-</div></div>
      <div class="card"><div class="label">Queue Depth</div><div class="val" id="m-queue">-</div></div>
    </div>
    <div class="endpoints">
      <h2 style="font-size:15px;margin-bottom:10px;">Core Endpoints</h2>
      <div class="ep"><span class="m">POST</span><span>/api/orders</span><span class="d">Idempotent order creation</span></div>
      <div class="ep"><span class="m">POST</span><span>/api/orders/:id/status</span><span class="d">State machine + async dispatch</span></div>
      <div class="ep"><span class="m">GET</span><span>/api/orders/:id/track</span><span class="d">Live SSE tracking &amp; ETA</span></div>
      <div class="ep"><span class="m">POST</span><span>/api/riders/:id/location</span><span class="d">High-freq GPS ping (5s)</span></div>
      <div class="ep"><span class="m">GET</span><span>/api/riders/:id/offers</span><span class="d">Active dispatch offers</span></div>
      <div class="ep"><span class="m">POST</span><span>/api/riders/:id/offers/:offerId/accept</span><span class="d">Atomic offer accept</span></div>
      <div class="ep"><span class="m">POST</span><span>/api/payments/webhook</span><span class="d">HMAC-SHA256 verified webhook</span></div>
      <div class="ep"><span class="m">POST</span><span>/api/support/ask</span><span class="d">Grounded tool-calling AI support</span></div>
      <div class="ep"><span class="m">POST</span><span>/api/eval/actors</span><span class="d">Automated test actor provisioning</span></div>
    </div>
  </div>
  <script>
    async function refresh() {
      try {
        const res = await fetch('/api/ops/metrics');
        const d = await res.json();
        document.getElementById('m-riders').textContent = d.riders.online_count;
        document.getElementById('m-assigned').textContent = d.total_assigned_orders;
        document.getElementById('m-violations').textContent = d.double_assignment_violations;
        document.getElementById('m-surge').textContent = d.surge.surge_multiplier.toFixed(2) + 'x';
        document.getElementById('m-batched').textContent = d.dispatch.total_batched_assignments;
        document.getElementById('m-queue').textContent = d.dispatch.queue.queue_depth;
      } catch (e) {}
    }
    refresh();
    setInterval(refresh, 3000);
  </script>
</body>
</html>`;
}
