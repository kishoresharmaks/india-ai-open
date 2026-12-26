import { Router } from 'express';
import { z } from 'zod';
import type { AppConfig } from '../config.js';
import { AppError } from '../errors.js';
import { createAuthMiddleware, requireRole } from '../middleware/auth.js';
import { parseWithSchema } from '../middleware/validate.js';
import type { PaymentService } from '../services/paymentService.js';

const createIntentSchema = z.object({
  order_id: z.string().min(1),
});

export function createPaymentsRouter(paymentService: PaymentService, config: AppConfig): Router {
  const router = Router();
  const requireAuth = createAuthMiddleware(config.jwtSecret);

  // POST /api/payments/create-intent (Mock payment intent helper)
  router.post('/create-intent', requireAuth, requireRole('customer', 'admin'), (req, res, next) => {
    try {
      const body = parseWithSchema(createIntentSchema, req.body);
      const intent = paymentService.createPaymentIntent(body.order_id, req.user!.sub, req.user!.role);
      res.status(201).json(intent);
    } catch (err) {
      next(err);
    }
  });

  // POST /api/payments/webhook (Exact eval contract: raw HMAC-SHA256 verification)
  router.post('/webhook', (req, res, next) => {
    try {
      const rawBody = req.rawBody;
      if (!rawBody) {
        throw new AppError(400, 'MISSING_RAW_BODY', 'Raw request body is required for webhook verification');
      }
      const signatureHeader = req.header('x-signature');
      const result = paymentService.processWebhook(rawBody, signatureHeader, req.body);
      res.status(200).json(result);
    } catch (err) {
      next(err);
    }
  });

  return router;
}
