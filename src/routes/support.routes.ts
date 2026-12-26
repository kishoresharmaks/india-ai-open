import { Router } from 'express';
import { z } from 'zod';
import type { AppConfig } from '../config.js';
import { createAuthMiddleware } from '../middleware/auth.js';
import { parseWithSchema } from '../middleware/validate.js';
import type { AiSupportService } from '../services/aiSupportService.js';

const supportAskSchema = z.object({
  order_id: z.string().min(1),
  question: z.string().min(1).max(1000),
});

export function createSupportRouter(supportService: AiSupportService, config: AppConfig): Router {
  const router = Router();
  const requireAuth = createAuthMiddleware(config.jwtSecret);

  // POST /api/support/ask
  router.post('/ask', requireAuth, (req, res, next) => {
    try {
      const body = parseWithSchema(supportAskSchema, req.body);
      const answer = supportService.ask(body.order_id, body.question, req.user!.sub, req.user!.role);
      res.json(answer);
    } catch (err) {
      next(err);
    }
  });

  return router;
}
