import { EventEmitter } from 'node:events';
import type { TrackingEvent } from '../types.js';

export class TrackingEventBus {
  private readonly emitter = new EventEmitter();

  constructor() {
    // Allow many concurrent SSE subscribers during 300-order simulations
    this.emitter.setMaxListeners(2000);
  }

  public publish(orderId: string, event: Omit<TrackingEvent, 'order_id' | 'timestamp'>): void {
    const payload: TrackingEvent = {
      ...event,
      order_id: orderId,
      timestamp: new Date().toISOString(),
    };
    this.emitter.emit(`order:${orderId}`, payload);
  }

  public subscribe(orderId: string, listener: (event: TrackingEvent) => void): () => void {
    const channel = `order:${orderId}`;
    this.emitter.on(channel, listener);
    return () => {
      this.emitter.off(channel, listener);
    };
  }

  public listenerCount(orderId: string): number {
    return this.emitter.listenerCount(`order:${orderId}`);
  }
}
