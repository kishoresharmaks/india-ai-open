import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

export class AppDatabase {
  public readonly db: DatabaseSync;
  public readonly dbPath: string;
  private txDepth = 0;

  constructor(dbPath: string) {
    this.dbPath = dbPath;
    if (dbPath !== ':memory:') {
      fs.mkdirSync(path.dirname(path.resolve(dbPath)), { recursive: true });
    }
    this.db = new DatabaseSync(dbPath);
    this.configure();
    this.migrate();
  }

  private configure(): void {
    this.db.exec('PRAGMA journal_mode = WAL;');
    this.db.exec('PRAGMA synchronous = NORMAL;');
    this.db.exec('PRAGMA foreign_keys = ON;');
    this.db.exec('PRAGMA busy_timeout = 5000;');
  }

  private migrate(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS users (
        id TEXT PRIMARY KEY,
        email TEXT NOT NULL UNIQUE,
        password_hash TEXT NOT NULL,
        name TEXT NOT NULL,
        role TEXT NOT NULL CHECK(role IN ('customer', 'restaurant', 'rider', 'admin')),
        capacity INTEGER NOT NULL DEFAULT 2,
        lat REAL,
        lng REAL,
        created_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS orders (
        id TEXT PRIMARY KEY,
        customer_id TEXT NOT NULL,
        restaurant_id TEXT NOT NULL,
        assigned_rider_id TEXT,
        status TEXT NOT NULL CHECK(status IN ('PLACED', 'ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED', 'CANCELLED')),
        payment_status TEXT NOT NULL DEFAULT 'PENDING' CHECK(payment_status IN ('PENDING', 'SUCCEEDED', 'FAILED')),
        total REAL NOT NULL,
        subtotal REAL NOT NULL,
        surge_multiplier REAL NOT NULL DEFAULT 1.0,
        surge_fee REAL NOT NULL DEFAULT 0.0,
        items_json TEXT NOT NULL,
        pickup_lat REAL NOT NULL,
        pickup_lng REAL NOT NULL,
        dropoff_lat REAL NOT NULL,
        dropoff_lng REAL NOT NULL,
        batched_with_order_id TEXT,
        idempotency_key TEXT,
        idempotency_hash TEXT,
        dispatch_attempts INTEGER NOT NULL DEFAULT 0,
        cancel_reason TEXT,
        notes TEXT,
        placed_at INTEGER NOT NULL,
        accepted_at INTEGER,
        ready_at INTEGER,
        assigned_at INTEGER,
        picked_up_at INTEGER,
        delivered_at INTEGER,
        cancelled_at INTEGER,
        updated_at INTEGER NOT NULL,
        FOREIGN KEY (customer_id) REFERENCES users(id),
        FOREIGN KEY (restaurant_id) REFERENCES users(id),
        FOREIGN KEY (assigned_rider_id) REFERENCES users(id)
      );

      CREATE UNIQUE INDEX IF NOT EXISTS idx_orders_idempotency
        ON orders(customer_id, idempotency_key)
        WHERE idempotency_key IS NOT NULL;

      CREATE INDEX IF NOT EXISTS idx_orders_status ON orders(status);
      CREATE INDEX IF NOT EXISTS idx_orders_rider_status ON orders(assigned_rider_id, status);
      CREATE INDEX IF NOT EXISTS idx_orders_customer ON orders(customer_id);
      CREATE INDEX IF NOT EXISTS idx_orders_restaurant ON orders(restaurant_id);

      CREATE TABLE IF NOT EXISTS order_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        order_id TEXT NOT NULL,
        event_type TEXT NOT NULL,
        from_status TEXT,
        to_status TEXT,
        actor_id TEXT,
        actor_role TEXT,
        metadata_json TEXT,
        created_at INTEGER NOT NULL,
        FOREIGN KEY (order_id) REFERENCES orders(id)
      );

      CREATE INDEX IF NOT EXISTS idx_order_events_order ON order_events(order_id, created_at);

      CREATE TABLE IF NOT EXISTS rider_locations (
        rider_id TEXT PRIMARY KEY,
        lat REAL NOT NULL,
        lng REAL NOT NULL,
        heading REAL,
        speed_kmh REAL,
        updated_at INTEGER NOT NULL,
        FOREIGN KEY (rider_id) REFERENCES users(id)
      );

      CREATE TABLE IF NOT EXISTS dispatch_offers (
        id TEXT PRIMARY KEY,
        order_id TEXT NOT NULL,
        rider_id TEXT NOT NULL,
        status TEXT NOT NULL CHECK(status IN ('PENDING', 'ACCEPTED', 'REJECTED', 'EXPIRED', 'CANCELLED')),
        distance_km REAL NOT NULL,
        surge_multiplier REAL NOT NULL DEFAULT 1.0,
        batched_with_order_id TEXT,
        attempt_number INTEGER NOT NULL DEFAULT 1,
        created_at INTEGER NOT NULL,
        expires_at INTEGER NOT NULL,
        responded_at INTEGER,
        FOREIGN KEY (order_id) REFERENCES orders(id),
        FOREIGN KEY (rider_id) REFERENCES users(id)
      );

      CREATE INDEX IF NOT EXISTS idx_offers_rider_status ON dispatch_offers(rider_id, status, expires_at);
      CREATE INDEX IF NOT EXISTS idx_offers_order_status ON dispatch_offers(order_id, status);
      CREATE INDEX IF NOT EXISTS idx_offers_pending_expiry ON dispatch_offers(status, expires_at);

      CREATE TABLE IF NOT EXISTS webhook_events (
        id TEXT PRIMARY KEY,
        event_type TEXT NOT NULL,
        order_id TEXT,
        amount REAL,
        payload_hash TEXT NOT NULL,
        processed_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS payment_intents (
        id TEXT PRIMARY KEY,
        order_id TEXT NOT NULL,
        amount REAL NOT NULL,
        currency TEXT NOT NULL DEFAULT 'INR',
        status TEXT NOT NULL CHECK(status IN ('PENDING', 'SUCCEEDED', 'FAILED')),
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        FOREIGN KEY (order_id) REFERENCES orders(id)
      );

      CREATE TABLE IF NOT EXISTS support_interactions (
        id TEXT PRIMARY KEY,
        order_id TEXT NOT NULL,
        user_id TEXT NOT NULL,
        question TEXT NOT NULL,
        answer TEXT NOT NULL,
        delay_reason TEXT NOT NULL,
        tool_calls_json TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );
    `);
  }

  /**
   * Executes a synchronous function inside an ACID IMMEDIATE transaction.
   * Serializes concurrent writers for double-assignment and capacity safety.
   */
  public transaction<T>(fn: () => T): T {
    if (this.txDepth > 0) {
      return fn();
    }
    this.db.exec('BEGIN IMMEDIATE;');
    this.txDepth += 1;
    try {
      const result = fn();
      this.db.exec('COMMIT;');
      return result;
    } catch (err) {
      try {
        this.db.exec('ROLLBACK;');
      } catch {
        // Ignore rollback failure if transaction already aborted
      }
      throw err;
    } finally {
      this.txDepth -= 1;
    }
  }

  public recordOrderEvent(
    orderId: string,
    eventType: string,
    fromStatus: string | null,
    toStatus: string | null,
    actorId: string | null,
    actorRole: string | null,
    metadata?: Record<string, unknown>,
    nowMs: number = Date.now(),
  ): void {
    this.db
      .prepare(
        `INSERT INTO order_events (order_id, event_type, from_status, to_status, actor_id, actor_role, metadata_json, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        orderId,
        eventType,
        fromStatus,
        toStatus,
        actorId,
        actorRole,
        metadata ? JSON.stringify(metadata) : null,
        nowMs,
      );
  }

  public close(): void {
    this.db.close();
  }
}
