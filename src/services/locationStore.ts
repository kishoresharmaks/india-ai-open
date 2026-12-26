import type { AppDatabase } from '../db/database.js';
import type { LatLng, RiderLocationSnapshot } from '../types.js';
import { haversineKm } from '../utils/geo.js';

export interface RiderLocationEntry {
  rider_id: string;
  lat: number;
  lng: number;
  heading: number | null;
  speed_kmh: number | null;
  updated_at: number;
}

export interface NearbyRiderResult {
  rider_id: string;
  lat: number;
  lng: number;
  heading: number | null;
  speed_kmh: number | null;
  distance_km: number;
  updated_at: number;
}

const CELL_SIZE_DEG = 0.02; // ~2.2 km per grid cell

/**
 * High-frequency rider location store backed by an in-memory spatial grid index
 * for O(1) writes and sub-millisecond nearest-neighbor queries, persisted to SQLite.
 * Riders silent longer than `offlineThresholdMs` (default 60s) are automatically offline.
 */
export class LocationStore {
  private readonly locations = new Map<string, RiderLocationEntry>();
  private readonly cells = new Map<string, Set<string>>();
  private readonly riderCell = new Map<string, string>();
  private readonly dirtyRiders = new Map<string, RiderLocationEntry>();
  private readonly offlineThresholdMs: number;
  private readonly database: AppDatabase;
  private flushTimer: NodeJS.Timeout | null = null;
  private totalPings = 0;
  private totalFlushedRows = 0;
  private totalFlushBatches = 0;

  constructor(database: AppDatabase, offlineThresholdSeconds: number, flushIntervalMs = 1000) {
    this.database = database;
    this.offlineThresholdMs = offlineThresholdSeconds * 1000;
    this.hydrateFromDatabase();

    if (flushIntervalMs > 0) {
      this.flushTimer = setInterval(() => {
        this.flush();
      }, flushIntervalMs);
      this.flushTimer.unref?.();
    }
  }

  private cellKey(lat: number, lng: number): string {
    const row = Math.floor(lat / CELL_SIZE_DEG);
    const col = Math.floor(lng / CELL_SIZE_DEG);
    return `${row}:${col}`;
  }

  private hydrateFromDatabase(): void {
    const rows = this.database.db
      .prepare('SELECT rider_id, lat, lng, heading, speed_kmh, updated_at FROM rider_locations')
      .all() as unknown as RiderLocationEntry[];

    for (const row of rows) {
      this.setInMemory(row);
    }
  }

  private setInMemory(entry: RiderLocationEntry): void {
    const prevKey = this.riderCell.get(entry.rider_id);
    const nextKey = this.cellKey(entry.lat, entry.lng);

    if (prevKey && prevKey !== nextKey) {
      const prevSet = this.cells.get(prevKey);
      if (prevSet) {
        prevSet.delete(entry.rider_id);
        if (prevSet.size === 0) this.cells.delete(prevKey);
      }
    }

    let nextSet = this.cells.get(nextKey);
    if (!nextSet) {
      nextSet = new Set<string>();
      this.cells.set(nextKey, nextSet);
    }
    nextSet.add(entry.rider_id);
    this.riderCell.set(entry.rider_id, nextKey);
    this.locations.set(entry.rider_id, entry);
  }

  public updateLocation(
    riderId: string,
    lat: number,
    lng: number,
    options: { heading?: number | null; speed_kmh?: number | null; timestampMs?: number } = {},
  ): RiderLocationSnapshot {
    const updatedAt = options.timestampMs ?? Date.now();
    const entry: RiderLocationEntry = {
      rider_id: riderId,
      lat,
      lng,
      heading: options.heading ?? null,
      speed_kmh: options.speed_kmh ?? null,
      updated_at: updatedAt,
    };

    this.setInMemory(entry);
    this.totalPings += 1;

    // Write-behind batching: latest GPS ping per rider coalesces in memory
    // and flushes to SQLite in a single transaction every 1s (zero hot-path disk stalls).
    this.dirtyRiders.set(riderId, entry);

    return { ...entry, online: true };
  }

  public flush(): number {
    if (this.dirtyRiders.size === 0) return 0;
    const batch = Array.from(this.dirtyRiders.values());
    this.dirtyRiders.clear();

    const stmt = this.database.db.prepare(
      `INSERT INTO rider_locations (rider_id, lat, lng, heading, speed_kmh, updated_at)
       VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT(rider_id) DO UPDATE SET
         lat = excluded.lat,
         lng = excluded.lng,
         heading = excluded.heading,
         speed_kmh = excluded.speed_kmh,
         updated_at = excluded.updated_at`,
    );

    this.database.transaction(() => {
      for (const entry of batch) {
        stmt.run(entry.rider_id, entry.lat, entry.lng, entry.heading, entry.speed_kmh, entry.updated_at);
      }
    });

    this.totalFlushedRows += batch.length;
    this.totalFlushBatches += 1;
    return batch.length;
  }

  public getFlushMetrics() {
    return {
      pending_dirty_riders: this.dirtyRiders.size,
      total_flushed_rows: this.totalFlushedRows,
      total_flush_batches: this.totalFlushBatches,
    };
  }

  public close(): void {
    if (this.flushTimer) {
      clearInterval(this.flushTimer);
      this.flushTimer = null;
    }
    this.flush();
  }

  public getLocation(riderId: string, nowMs: number = Date.now()): RiderLocationSnapshot | null {
    const entry = this.locations.get(riderId);
    if (!entry) return null;
    const online = nowMs - entry.updated_at <= this.offlineThresholdMs;
    return { ...entry, online };
  }

  public isOnline(riderId: string, nowMs: number = Date.now()): boolean {
    const entry = this.locations.get(riderId);
    if (!entry) return false;
    return nowMs - entry.updated_at <= this.offlineThresholdMs;
  }

  public getOnlineRiderCount(nowMs: number = Date.now()): number {
    let count = 0;
    for (const entry of this.locations.values()) {
      if (nowMs - entry.updated_at <= this.offlineThresholdMs) {
        count += 1;
      }
    }
    return count;
  }

  public getTotalPings(): number {
    return this.totalPings;
  }

  /**
   * Finds online riders within `radiusKm` of `center`, sorted by ascending Haversine distance.
   */
  public findNearbyOnlineRiders(
    center: LatLng,
    radiusKm: number,
    options: { excludeRiderIds?: Set<string>; nowMs?: number } = {},
  ): NearbyRiderResult[] {
    const nowMs = options.nowMs ?? Date.now();
    const exclude = options.excludeRiderIds;

    // Convert radiusKm to grid cell span with generous margin for longitude convergence
    const latDegSpan = radiusKm / 110.574;
    const cosLat = Math.max(0.2, Math.cos((center.lat * Math.PI) / 180));
    const lngDegSpan = radiusKm / (111.32 * cosLat);

    const minRow = Math.floor((center.lat - latDegSpan) / CELL_SIZE_DEG);
    const maxRow = Math.floor((center.lat + latDegSpan) / CELL_SIZE_DEG);
    const minCol = Math.floor((center.lng - lngDegSpan) / CELL_SIZE_DEG);
    const maxCol = Math.floor((center.lng + lngDegSpan) / CELL_SIZE_DEG);

    const results: NearbyRiderResult[] = [];
    const totalCellsToScan = (maxRow - minRow + 1) * (maxCol - minCol + 1);

    if (totalCellsToScan <= 400) {
      for (let r = minRow; r <= maxRow; r += 1) {
        for (let c = minCol; c <= maxCol; c += 1) {
          const set = this.cells.get(`${r}:${c}`);
          if (!set) continue;
          for (const riderId of set) {
            if (exclude?.has(riderId)) continue;
            const entry = this.locations.get(riderId);
            if (!entry) continue;
            if (nowMs - entry.updated_at > this.offlineThresholdMs) continue;
            const distanceKm = haversineKm(center, entry);
            if (distanceKm <= radiusKm) {
              results.push({
                rider_id: entry.rider_id,
                lat: entry.lat,
                lng: entry.lng,
                heading: entry.heading,
                speed_kmh: entry.speed_kmh,
                distance_km: Number(distanceKm.toFixed(4)),
                updated_at: entry.updated_at,
              });
            }
          }
        }
      }
    } else {
      // Fallback linear scan for very large radii
      for (const entry of this.locations.values()) {
        if (exclude?.has(entry.rider_id)) continue;
        if (nowMs - entry.updated_at > this.offlineThresholdMs) continue;
        const distanceKm = haversineKm(center, entry);
        if (distanceKm <= radiusKm) {
          results.push({
            rider_id: entry.rider_id,
            lat: entry.lat,
            lng: entry.lng,
            heading: entry.heading,
            speed_kmh: entry.speed_kmh,
            distance_km: Number(distanceKm.toFixed(4)),
            updated_at: entry.updated_at,
          });
        }
      }
    }

    results.sort((a, b) => a.distance_km - b.distance_km);
    return results;
  }
}
