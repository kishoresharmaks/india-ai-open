# Tomato Live — Order Dispatch & Live Tracking Backend

High-concurrency backend built for **Tomato Live** (50,000 orders/day city scale): order lifecycle state machine, HMAC-signed payment webhooks, high-frequency spatial rider location store, async double-assignment-safe dispatch worker (with route batching & surge awareness), real-time SSE tracking with ETA, and grounded tool-calling AI support.

---

## Quick Start

```bash
# 1. Install dependencies
npm install

# 2. Configure environment
cp .env.example .env

# 3. Run in development
npm run dev

# 4. Or build and run production
npm run build
npm start
```

Open:
- **Live Status Dashboard**: `http://localhost:4000/`
- **Interactive OpenAPI Docs**: `http://localhost:4000/docs`
- **OpenAPI 3.1 JSON**: `http://localhost:4000/openapi.json`
- **Health Check**: `http://localhost:4000/health`
- **Live Metrics & Double-Assignment Check**: `http://localhost:4000/api/ops/metrics`

---

## Testing & Simulation

```bash
# Run integration test suite (auth, idempotency, webhooks, state machine,
# 60s offline detection, dispatch timeout/late accept, parallel race, capacity, AI support)
npm test

# Run 100-rider, 200-order load simulator against a running server
BASE_URL=http://localhost:4000 npm run simulate
```

---

## Demo Test Logins

Seeded automatically on startup (password for all: `Tomato@123`):

| Role | Email | Password |
| :--- | :--- | :--- |
| Admin | `admin@tomato.live` | `Tomato@123` |
| Customer | `customer@tomato.live` | `Tomato@123` |
| Restaurant | `restaurant@tomato.live` | `Tomato@123` |
| Rider (`capacity=2`) | `rider@tomato.live` | `Tomato@123` |

---

## API Contract & Eval Hooks

| Endpoint | Method | Purpose |
| :--- | :--- | :--- |
| `/api/auth/register` | `POST` | Register `customer`, `restaurant`, `rider`, or `admin` |
| `/api/auth/login` | `POST` | Login and obtain JWT token |
| `/api/orders` | `POST` | Idempotent order creation (`Idempotency-Key` header) |
| `/api/orders/:id` | `GET` | Fetch order (`id`, `status`, `total`, `eta`, `rider_location`) |
| `/api/orders/:id/status` | `POST` | State machine transition; enqueues async dispatch on `READY` |
| `/api/orders/:id/track` | `GET` | Real-time SSE stream (`Bearer` header or `?token=<jwt>`) |
| `/api/riders/:id/location` | `POST` | High-frequency GPS ping (~5s); silent >60s goes offline |
| `/api/riders/:id/offers` | `GET` | Active non-expired offers: `{ offers: [{ offer_id, order_id, ... }] }` |
| `/api/riders/:id/offers/:offerId/accept` | `POST` | Atomic offer acceptance (TTL, capacity, zero double assignment) |
| `/api/riders/:id/offers/:offerId/reject` | `POST` | Reject offer and immediately re-enqueue next rider |
| `/api/payments/webhook` | `POST` | Raw HMAC-SHA256 `X-Signature: t=<unix>,v1=<hex>` webhook |
| `/api/support/ask` | `POST` | Grounded tool-calling AI support & delay classification |
| `/api/ops/metrics` | `GET` | Live queue depth, surge multiplier, double-assignment check |
| `/api/ops/delays` | `GET` | Aggregated delay classifications for ops |
| `/api/ops/surge` | `GET` | Real-time demand/supply surge multiplier |
| `/api/eval/actors` | `POST` | Test actor provisioning (enabled via `ENABLE_EVAL_HOOKS=true`) |

### AI Support Tool Names

Every `POST /api/support/ask` executes these tools in order against live DB state and never invents a status:
1. `get_order_status`
2. `get_order_timeline`
3. `get_rider_location`
4. `get_dispatch_history`
5. `classify_delay_reason`

### SSE Events (`GET /api/orders/:id/track`)

- `snapshot` — sent immediately on subscribe with full order, rider location, and ETA
- `status.changed` — order lifecycle transitions and payment acceptance
- `offer.created` — async dispatch worker created an offer for a nearby rider
- `order.assigned` — rider accepted offer; includes initial rider location & ETA
- `rider.location` — live GPS update from assigned rider
- `eta.updated` — recalculated ETA based on Haversine × road factor (1.35) and speed
- `heartbeat` — keep-alive event every 15s

---

## Feature Status Matrix

| Requirement | Status | Notes |
| :--- | :--- | :--- |
| M1 Auth, roles, validation, error format | ✅ Done | JWT (`customer`, `restaurant`, `rider`, `admin`), Zod, uniform `{ error: { code, message, requestId } }` |
| M2 Order state machine & idempotency | ✅ Done | Legal transitions, payment gate, `Idempotency-Key` replay + payload hash conflict check |
| M3 Rider locations & 60s offline | ✅ Done | In-memory spatial grid (`O(1)` writes) + SQLite persistence; silent >60s marks offline |
| M4 Async dispatch & concurrency safety | ✅ Done | Worker queue outside HTTP request, 30s offer TTL sweeper, `BEGIN IMMEDIATE` atomic accept |
| M5 Live tracking & ETA | ✅ Done | SSE stream with `snapshot`, live location, ETA, and 15s heartbeat |
| M6 Signed payment webhook | ✅ Done | Raw-body HMAC-SHA256 (`timingSafeEqual`), 300s replay window, event `id` deduplication |
| M7 Grounded AI support & delay classifier | ✅ Done | Explicit 5-tool pipeline; zero hallucinated statuses; ops breakdown at `/api/ops/delays` |
| G1 Integration tests for dispatch races | ✅ Done | Vitest + Supertest covering parallel accept race, capacity, late accept, webhooks |
| G2 Load simulator (200 orders, 100 riders) | ✅ Done | `npm run simulate` with live GPS movement and zero-double-assignment assertion |
| Bonus: Route batching (2 orders/rider) | ✅ Done | Pickup proximity + route detour evaluation respecting `rider_capacity` |
| Bonus: Surge-aware assignment | ✅ Done | Demand/supply ratio adjusts dispatch scoring and surge multiplier |
| Bonus: Sliding-window rate limiting | ✅ Done | Per-user/IP headers (`X-RateLimit-*`) and `429 RATE_LIMITED` |

---

## AI Usage Log

- **Planning & Architecture**: Used AI assistance to review concurrency edge cases (late accept after 30s TTL, dual-write race guards, raw-body HMAC verification, and route batching detour math).
- **Code Generation & Testing**: Built modular TypeScript modules, OpenAPI 3.1 spec, Vitest integration tests, and the 100-rider load simulator iteratively, verifying every requirement against the automated test suite.
- **Verification**: All code was reviewed, typechecked (`tsc --noEmit`), built (`tsc`), and tested (`vitest run`) locally.
