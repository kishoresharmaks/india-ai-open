# Tomato Live — Architecture & Design

## System Overview

Tomato Live is designed as a modular, single-deployable TypeScript/Node.js backend with strict separation between the HTTP layer, the async dispatch worker queue, the high-frequency spatial location index, and the ACID transactional persistence layer.

```mermaid
flowchart LR
  subgraph Clients
    Cust["Customer App / SSE"]
    Rest["Restaurant Portal"]
    Rider["Rider App (5s GPS)"]
    Pay["Payment Provider"]
    Ops["Ops / AI Support"]
  end

  subgraph API["Tomato Live HTTP Layer (Express)"]
    Auth["JWT Auth + Roles + Rate Limit"]
    OrdersAPI["Orders API"]
    RidersAPI["Riders API"]
    WebhookAPI["Webhook Verifier (HMAC)"]
    SupportAPI["AI Support Tool Agent"]
    SSE["SSE Realtime Gateway"]
  end

  subgraph Core["Core Engine & Async Workers"]
    Queue["Async Dispatch Queue + 500ms Sweeper"]
    Dispatch["Dispatch Service (Surge + Batching)"]
    LocStore["Spatial Grid Index (2.2km cells)"]
    Bus["Typed Event Bus"]
  end

  DB[("SQLite WAL (BEGIN IMMEDIATE ACID)")]

  Cust --> Auth --> OrdersAPI
  Cust --> SSE
  Rest --> Auth --> OrdersAPI
  Rider --> Auth --> RidersAPI
  Pay --> WebhookAPI
  Ops --> Auth --> SupportAPI

  OrdersAPI -->|enqueue READY| Queue
  Queue --> Dispatch
  Dispatch --> LocStore
  Dispatch --> DB
  Dispatch --> Bus

  RidersAPI --> LocStore
  RidersAPI --> DB
  RidersAPI --> Bus
  WebhookAPI --> DB
  WebhookAPI --> Bus
  SupportAPI --> DB
  SupportAPI --> LocStore
  Bus --> SSE
```

---

## Data Model

```mermaid
erDiagram
  USERS ||--o{ ORDERS : places
  USERS ||--o{ ORDERS : fulfills
  USERS ||--o{ ORDERS : delivers
  USERS ||--o| RIDER_LOCATIONS : reports
  ORDERS ||--o{ ORDER_EVENTS : logs
  ORDERS ||--o{ DISPATCH_OFFERS : receives
  USERS ||--o{ DISPATCH_OFFERS : offered
  ORDERS ||--o{ PAYMENT_INTENTS : has
  ORDERS ||--o{ SUPPORT_INTERACTIONS : queried

  USERS {
    text id PK
    text email UK
    text role
    int capacity
    real lat
    real lng
  }

  ORDERS {
    text id PK
    text customer_id FK
    text restaurant_id FK
    text assigned_rider_id FK
    text status
    text payment_status
    real total
    real surge_multiplier
    text batched_with_order_id
    text idempotency_key UK
  }

  DISPATCH_OFFERS {
    text id PK
    text order_id FK
    text rider_id FK
    text status
    real distance_km
    real surge_multiplier
    text batched_with_order_id
    int expires_at
  }

  RIDER_LOCATIONS {
    text rider_id PK
    real lat
    real lng
    real speed_kmh
    int updated_at
  }

  WEBHOOK_EVENTS {
    text id PK
    text event_type
    text order_id
    text payload_hash
    int processed_at
  }
```

---

## Critical Design Decisions (Walkthrough Q&A)

### 1. How do we prevent double assignment under parallel dispatch?

Double assignment is impossible due to **three layers of defense**:
1. **Single-writer ACID serialization (`BEGIN IMMEDIATE`)**: Both `attemptDispatch` and `acceptOffer` execute inside SQLite `BEGIN IMMEDIATE` transactions. Concurrent HTTP requests or worker ticks are serialized at the database lock level before any read-modify-write decision occurs.
2. **Conditional SQL update guard**: Even inside the transaction, the assignment query explicitly checks state:
   ```sql
   UPDATE orders
   SET assigned_rider_id = ?, assigned_at = ?, updated_at = ?
   WHERE id = ? AND assigned_rider_id IS NULL AND status = 'READY'
   ```
   If `changes !== 1`, the request rolls back and returns `409 ORDER_ALREADY_ASSIGNED`.
3. **Sibling offer cancellation + capacity check**: In the exact same transaction, we count active orders (`status IN ('READY', 'PICKED_UP')`) against `rider.capacity`, reject with `409 RIDER_AT_CAPACITY` if full, and mark all other `PENDING` offers for the order as `CANCELLED`.

### 2. What happens when a rider accepts after the 30-second timeout?

- A background sweeper (`DispatchQueue.sweep()`) runs every 500ms, marking `PENDING` offers with `expires_at <= now` as `EXPIRED` and re-enqueueing the order so the **next nearest rider** receives an offer.
- Even if a rider's `POST /api/riders/:id/offers/:offerId/accept` arrives milliseconds after expiry **before** the sweeper tick runs, `acceptOffer()` checks `offer.expires_at <= nowMs` inside the transaction:
  - It persists `status = 'EXPIRED'` with event reason `late_accept_after_timeout`.
  - It commits that state update and throws `409 OFFER_EXPIRED`.
  - The order remains safe for the next rider.

### 3. How do location writes scale?

- **O(1) spatial grid index**: Rider coordinates are mapped to fixed ~2.2 km grid cells (`floor(lat / 0.02):floor(lng / 0.02)`). Updating a rider's position moves their ID between cell sets in `O(1)` time without scanning the fleet.
- **Write-behind coalescing batch flush**: Incoming GPS pings update the in-memory spatial grid and SSE tracking stream immediately, and coalesce into a `dirtyRiders` map (latest coordinate per rider). A background timer flushes the entire dirty batch inside **one** SQLite `BEGIN IMMEDIATE` transaction every 1 second (and on graceful shutdown), turning thousands of individual disk writes into a single batched commit. Live flush metrics are exposed at `/api/ops/metrics` (`riders.write_behind`).
- **Fast nearby queries**: Nearest-rider lookup scans only the bounding grid cells covering the search radius (`3 km → 6 km → 12 km → 25 km`), checks staleness (`now - updated_at <= 60s`), and sorts by exact Haversine distance.
- **Dedicated hot-path rate limiting**: `/api/riders/:id/location` bypasses the general API limiter and uses a higher-ceiling dedicated limiter (`LOCATION_RATE_LIMIT_MAX=3000/min`), ensuring 100+ riders pinging every 5 seconds never throttle.
- **Multi-instance evolution path**: The `LocationStore` interface is cleanly isolated so horizontal scaling swaps the in-memory grid for **Redis GEO (`GEOADD`/`GEOSEARCH`)** with Redis Streams / BullMQ for the dispatch queue and Postgres (`SELECT ... FOR UPDATE`) for order state.

### 4. Payment webhook security & idempotency

- Raw request bytes are captured in `express.json({ verify })` **before** JSON parsing modifies whitespace or key order.
- Signature verification computes `HMAC-SHA256(secret, "<timestamp>.<rawBody>")` and compares with `crypto.timingSafeEqual` to prevent timing attacks.
- Replay attacks are blocked two ways:
  1. Timestamp drift outside `±300s` returns `401 STALE_WEBHOOK_TIMESTAMP`.
  2. Processed event IDs are stored in `webhook_events (id PK)` inside the same transaction that updates `orders.payment_status`, so duplicate deliveries safely return `200 { received: true, duplicate: true }`.

### 5. Grounded AI Support

`POST /api/support/ask` never fabricates status, ETA, or rider position. Every question executes 5 explicit read-only tools (`get_order_status`, `get_order_timeline`, `get_rider_location`, `get_dispatch_history`, `classify_delay_reason`) and synthesizes the response directly from those tool outputs, recording the full `tool_calls` trace for auditability.

---

## Trade-offs

| Choice | Benefit | Trade-off & Mitigation |
| :--- | :--- | :--- |
| SQLite WAL (`node:sqlite`) | Zero native build deps, zero external DB outage risk, sub-ms `BEGIN IMMEDIATE` ACID locking | Single-node writer; for multi-region scale, swap `AppDatabase` adapter for Postgres + row-level locks |
| In-memory spatial grid + DB sync | Sub-ms GPS ingestion and nearest-rider queries | Per-node state; swap `LocationStore` for Redis GEO in multi-instance deployments |
| SSE over WebSockets | Works cleanly over HTTP/1.1, proxies, CDNs, curl, and EventSource with automatic reconnect | One-way server→client (ideal for tracking; rider GPS pings use stateless HTTP POST) |
| Deterministic tool-calling AI | 100% grounded, zero hallucination, works with zero external API latency/failure | Optional LLM phrasing adapter can be layered on top using the exact same tool outputs |
