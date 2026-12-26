import type { AppConfig } from '../config.js';
import { logger } from '../utils/logger.js';
import type { DispatchService } from './dispatchService.js';

interface DispatchJob {
  orderId: string;
  enqueuedAt: number;
  reason: string;
}

/**
 * Asynchronous dispatch worker queue.
 * Ensures order dispatch NEVER blocks or runs inside HTTP request handlers.
 * Includes job deduplication, bounded worker concurrency, and periodic offer expiry sweeping.
 */
export class DispatchQueue {
  private readonly queue: DispatchJob[] = [];
  private readonly queuedOrderIds = new Set<string>();
  private activeWorkers = 0;
  private sweepTimer: NodeJS.Timeout | null = null;
  private stopped = false;

  private totalEnqueued = 0;
  private totalProcessed = 0;
  private totalFailed = 0;
  private lastSweepAt: number | null = null;

  constructor(
    private readonly dispatchService: DispatchService,
    private readonly config: AppConfig,
  ) {}

  public start(): void {
    if (this.sweepTimer) return;
    this.stopped = false;
    this.sweepTimer = setInterval(() => {
      this.sweep();
    }, this.config.dispatchSweepIntervalMs);
    this.sweepTimer.unref?.();
    logger.info('dispatch_queue.started', {
      concurrency: this.config.dispatchWorkerConcurrency,
      sweep_interval_ms: this.config.dispatchSweepIntervalMs,
    });
  }

  public stop(): void {
    this.stopped = true;
    if (this.sweepTimer) {
      clearInterval(this.sweepTimer);
      this.sweepTimer = null;
    }
    this.queue.length = 0;
    this.queuedOrderIds.clear();
  }

  public enqueue(orderId: string, reason: string = 'order_ready'): void {
    if (this.stopped) return;
    if (this.queuedOrderIds.has(orderId)) return;

    this.queuedOrderIds.add(orderId);
    this.queue.push({ orderId, enqueuedAt: Date.now(), reason });
    this.totalEnqueued += 1;

    // Always schedule asynchronously outside the current HTTP call stack
    setImmediate(() => this.drain());
  }

  public sweep(): void {
    if (this.stopped) return;
    const now = Date.now();
    this.lastSweepAt = now;

    try {
      const expiredOrderIds = this.dispatchService.sweepExpiredOffers(now);
      for (const orderId of expiredOrderIds) {
        this.enqueue(orderId, 'offer_expired');
      }

      const waitingOrders = this.dispatchService.findUnassignedReadyOrdersWithoutOffer(now);
      for (const orderId of waitingOrders) {
        this.enqueue(orderId, 'retry_sweep');
      }
    } catch (err) {
      logger.error('dispatch_queue.sweep_error', {
        message: err instanceof Error ? err.message : String(err),
      });
    }
  }

  private drain(): void {
    if (this.stopped) return;

    while (this.activeWorkers < this.config.dispatchWorkerConcurrency && this.queue.length > 0) {
      const job = this.queue.shift();
      if (!job) break;
      this.queuedOrderIds.delete(job.orderId);
      this.activeWorkers += 1;

      setImmediate(() => {
        try {
          const result = this.dispatchService.attemptDispatch(job.orderId);
          this.totalProcessed += 1;
          if (result.action === 'OFFER_CREATED') {
            logger.info('dispatch.offer_created', {
              order_id: job.orderId,
              offer_id: result.offer_id,
              rider_id: result.rider_id,
              distance_km: result.distance_km,
              batched: Boolean(result.batched_with_order_id),
              reason: job.reason,
            });
          }
        } catch (err) {
          this.totalFailed += 1;
          logger.error('dispatch_queue.job_error', {
            order_id: job.orderId,
            message: err instanceof Error ? err.message : String(err),
          });
        } finally {
          this.activeWorkers -= 1;
          if (this.queue.length > 0) {
            setImmediate(() => this.drain());
          }
        }
      });
    }
  }

  public getMetrics() {
    return {
      queue_depth: this.queue.length,
      active_workers: this.activeWorkers,
      total_enqueued: this.totalEnqueued,
      total_processed: this.totalProcessed,
      total_failed: this.totalFailed,
      last_sweep_at: this.lastSweepAt ? new Date(this.lastSweepAt).toISOString() : null,
    };
  }
}
