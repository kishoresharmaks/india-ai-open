import type { Request, Response, NextFunction, RequestHandler } from 'express';
import { AppError } from '../errors.js';

interface Bucket {
  timestamps: number[];
}

export function createRateLimiter(options: {
  windowMs: number;
  maxRequests: number;
  keyPrefix: string;
  skip?: (req: Request) => boolean;
}): RequestHandler {
  const buckets = new Map<string, Bucket>();

  // Periodic cleanup to prevent unbounded memory growth
  const cleanupTimer = setInterval(() => {
    const cutoff = Date.now() - options.windowMs;
    for (const [key, bucket] of buckets.entries()) {
      bucket.timestamps = bucket.timestamps.filter((ts) => ts > cutoff);
      if (bucket.timestamps.length === 0) {
        buckets.delete(key);
      }
    }
  }, Math.max(options.windowMs, 30_000));
  cleanupTimer.unref?.();

  return (req: Request, res: Response, next: NextFunction): void => {
    if (options.skip?.(req)) {
      next();
      return;
    }

    const now = Date.now();
    const cutoff = now - options.windowMs;
    const authHeader = req.header('authorization');
    const identity =
      req.user?.sub ||
      (authHeader && authHeader.length > 16 ? `tok:${authHeader.slice(-24)}` : null) ||
      req.ip ||
      req.socket.remoteAddress ||
      'unknown';
    const key = `${options.keyPrefix}:${identity}`;

    let bucket = buckets.get(key);
    if (!bucket) {
      bucket = { timestamps: [] };
      buckets.set(key, bucket);
    }

    bucket.timestamps = bucket.timestamps.filter((ts) => ts > cutoff);
    const remaining = Math.max(0, options.maxRequests - bucket.timestamps.length - 1);
    const resetAt = Math.ceil((now + options.windowMs) / 1000);

    res.setHeader('X-RateLimit-Limit', String(options.maxRequests));
    res.setHeader('X-RateLimit-Remaining', String(remaining));
    res.setHeader('X-RateLimit-Reset', String(resetAt));

    if (bucket.timestamps.length >= options.maxRequests) {
      res.setHeader('Retry-After', String(Math.ceil(options.windowMs / 1000)));
      next(new AppError(429, 'RATE_LIMITED', 'Too many requests. Please slow down and try again.'));
      return;
    }

    bucket.timestamps.push(now);
    next();
  };
}
