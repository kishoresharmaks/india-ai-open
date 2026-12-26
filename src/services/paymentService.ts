import type { AppDatabase } from '../db/database.js';
import { AppError } from '../errors.js';
import type { OrderRecord } from '../types.js';
import {
  newId,
  parseWebhookSignatureHeader,
  sha256Hex,
  verifyWebhookSignature,
} from '../utils/crypto.js';
import type { TrackingEventBus } from './eventBus.js';
import { formatOrderResponse } from './orderStateMachine.js';

export interface WebhookResult {
  received: true;
  duplicate: boolean;
  event_id: string;
  order_id?: string;
  order_status?: string;
  payment_status?: string;
}

export class PaymentService {
  constructor(
    private readonly database: AppDatabase,
    private readonly eventBus: TrackingEventBus,
    private readonly webhookSecret: string,
    private readonly toleranceSeconds: number,
  ) {}

  public createPaymentIntent(orderId: string, requesterId: string, requesterRole: string) {
    const order = this.database.db
      .prepare('SELECT * FROM orders WHERE id = ?')
      .get(orderId) as unknown as OrderRecord | undefined;

    if (!order) {
      throw new AppError(404, 'ORDER_NOT_FOUND', `Order '${orderId}' not found`);
    }
    if (requesterRole !== 'admin' && order.customer_id !== requesterId) {
      throw new AppError(403, 'FORBIDDEN', 'Only the order customer or admin can create a payment intent');
    }

    const now = Date.now();
    const id = newId('pi');
    this.database.db
      .prepare(
        `INSERT INTO payment_intents (id, order_id, amount, currency, status, created_at, updated_at)
         VALUES (?, ?, ?, 'INR', 'PENDING', ?, ?)`,
      )
      .run(id, order.id, order.total, now, now);

    return {
      id,
      order_id: order.id,
      amount: order.total,
      currency: 'INR',
      status: 'PENDING',
    };
  }

  public processWebhook(rawBody: Buffer, signatureHeader: string | undefined, payload: unknown): WebhookResult {
    if (!signatureHeader) {
      throw new AppError(401, 'MISSING_SIGNATURE', 'Missing X-Signature webhook header');
    }

    const parsedSig = parseWebhookSignatureHeader(signatureHeader);
    if (!parsedSig) {
      throw new AppError(401, 'INVALID_SIGNATURE_FORMAT', 'Malformed X-Signature header. Expected t=<unix>,v1=<hex>');
    }

    const nowSeconds = Math.floor(Date.now() / 1000);
    if (Math.abs(nowSeconds - parsedSig.timestamp) > this.toleranceSeconds) {
      throw new AppError(
        401,
        'STALE_WEBHOOK_TIMESTAMP',
        `Webhook timestamp is outside the ${this.toleranceSeconds}s tolerance window`,
      );
    }

    const valid = verifyWebhookSignature(this.webhookSecret, parsedSig.timestamp, rawBody, parsedSig.v1);
    if (!valid) {
      throw new AppError(401, 'INVALID_SIGNATURE', 'Webhook HMAC-SHA256 signature verification failed');
    }

    if (typeof payload !== 'object' || payload === null) {
      throw new AppError(400, 'INVALID_WEBHOOK_PAYLOAD', 'Webhook body must be a JSON object');
    }

    const event = payload as {
      id?: unknown;
      type?: unknown;
      data?: { order_id?: unknown; amount?: unknown };
    };

    if (typeof event.id !== 'string' || event.id.trim().length === 0) {
      throw new AppError(400, 'INVALID_WEBHOOK_PAYLOAD', 'Webhook event id is required');
    }
    if (typeof event.type !== 'string' || event.type.trim().length === 0) {
      throw new AppError(400, 'INVALID_WEBHOOK_PAYLOAD', 'Webhook event type is required');
    }

    const eventId = event.id.trim();
    const eventType = event.type.trim();
    const orderId = typeof event.data?.order_id === 'string' ? event.data.order_id.trim() : null;
    const amount = typeof event.data?.amount === 'number' ? event.data.amount : null;
    const payloadHash = sha256Hex(rawBody);

    const outcome = this.database.transaction<WebhookResult & { orderAfter?: OrderRecord }>(() => {
      const existing = this.database.db
        .prepare('SELECT id FROM webhook_events WHERE id = ?')
        .get(eventId) as unknown as { id: string } | undefined;

      if (existing) {
        return { received: true, duplicate: true, event_id: eventId, order_id: orderId ?? undefined };
      }

      const now = Date.now();
      this.database.db
        .prepare(
          `INSERT INTO webhook_events (id, event_type, order_id, amount, payload_hash, processed_at)
           VALUES (?, ?, ?, ?, ?, ?)`,
        )
        .run(eventId, eventType, orderId, amount, payloadHash, now);

      if (!orderId) {
        return { received: true, duplicate: false, event_id: eventId };
      }

      const order = this.database.db
        .prepare('SELECT * FROM orders WHERE id = ?')
        .get(orderId) as unknown as OrderRecord | undefined;

      if (!order) {
        return { received: true, duplicate: false, event_id: eventId, order_id: orderId };
      }

      if (eventType === 'payment.succeeded') {
        const shouldAccept = order.status === 'PLACED';
        const nextStatus = shouldAccept ? 'ACCEPTED' : order.status;

        this.database.db
          .prepare(
            `UPDATE orders
             SET payment_status = 'SUCCEEDED',
                 status = ?,
                 accepted_at = COALESCE(accepted_at, ?),
                 updated_at = ?
             WHERE id = ?`,
          )
          .run(nextStatus, shouldAccept ? now : null, now, order.id);

        this.database.db
          .prepare(`UPDATE payment_intents SET status = 'SUCCEEDED', updated_at = ? WHERE order_id = ?`)
          .run(now, order.id);

        this.database.recordOrderEvent(
          order.id,
          'PAYMENT_SUCCEEDED',
          order.status,
          nextStatus,
          'payment_webhook',
          'admin',
          { webhook_event_id: eventId, amount },
          now,
        );

        const updated = this.database.db
          .prepare('SELECT * FROM orders WHERE id = ?')
          .get(order.id) as unknown as OrderRecord;

        return {
          received: true,
          duplicate: false,
          event_id: eventId,
          order_id: order.id,
          order_status: updated.status,
          payment_status: updated.payment_status,
          orderAfter: updated,
        };
      }

      if (eventType === 'payment.failed') {
        this.database.db
          .prepare(`UPDATE orders SET payment_status = 'FAILED', updated_at = ? WHERE id = ?`)
          .run(now, order.id);

        this.database.db
          .prepare(`UPDATE payment_intents SET status = 'FAILED', updated_at = ? WHERE order_id = ?`)
          .run(now, order.id);

        this.database.recordOrderEvent(
          order.id,
          'PAYMENT_FAILED',
          order.status,
          order.status,
          'payment_webhook',
          'admin',
          { webhook_event_id: eventId, amount },
          now,
        );

        return {
          received: true,
          duplicate: false,
          event_id: eventId,
          order_id: order.id,
          order_status: order.status,
          payment_status: 'FAILED',
        };
      }

      return { received: true, duplicate: false, event_id: eventId, order_id: order.id };
    });

    if (outcome.orderAfter) {
      const formatted = formatOrderResponse(outcome.orderAfter);
      this.eventBus.publish(outcome.orderAfter.id, {
        type: 'status.changed',
        data: {
          order: formatted,
          status: formatted.status,
          payment_status: formatted.payment_status,
          reason: 'payment.succeeded',
        },
      });
    }

    return {
      received: true,
      duplicate: outcome.duplicate,
      event_id: outcome.event_id,
      ...(outcome.order_id ? { order_id: outcome.order_id } : {}),
      ...(outcome.order_status ? { order_status: outcome.order_status } : {}),
      ...(outcome.payment_status ? { payment_status: outcome.payment_status } : {}),
    };
  }
}
