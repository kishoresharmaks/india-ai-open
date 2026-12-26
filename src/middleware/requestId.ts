import crypto from 'node:crypto';
import type { Request, Response, NextFunction } from 'express';

export function requestIdMiddleware(req: Request, res: Response, next: NextFunction): void {
  const incoming = req.header('x-request-id');
  const id = incoming && incoming.trim().length > 0 && incoming.length <= 128
    ? incoming.trim()
    : `req_${crypto.randomUUID().replace(/-/g, '').slice(0, 12)}`;
  res.setHeader('X-Request-Id', id);
  next();
}
