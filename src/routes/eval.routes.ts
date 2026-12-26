import { Router } from 'express';
import { z } from 'zod';
import type { AppConfig } from '../config.js';
import type { AppDatabase } from '../db/database.js';
import { AppError } from '../errors.js';
import { signToken } from '../middleware/auth.js';
import { parseWithSchema } from '../middleware/validate.js';
import type { LocationStore } from '../services/locationStore.js';
import { hashPassword, newId } from '../utils/crypto.js';

const actorsSchema = z.object({
  riders: z.number().int().min(0).max(500).default(0),
  restaurants: z.number().int().min(0).max(200).default(0),
  customers: z.number().int().min(0).max(500).default(0),
  near: z
    .object({
      lat: z.number().min(-90).max(90),
      lng: z.number().min(-180).max(180),
    })
    .default({ lat: 12.9716, lng: 77.5946 }),
  rider_capacity: z.number().int().min(1).max(10).default(2),
});

export function createEvalRouter(
  database: AppDatabase,
  locationStore: LocationStore,
  config: AppConfig,
): Router {
  const router = Router();

  // POST /api/eval/actors (Exact automated test hook contract)
  router.post('/actors', (req, res, next) => {
    try {
      if (!config.enableEvalHooks) {
        throw new AppError(404, 'EVAL_HOOKS_DISABLED', 'Eval hooks are disabled on this environment');
      }

      const body = parseWithSchema(actorsSchema, req.body ?? {});
      const now = Date.now();
      const batchPasswordHash = hashPassword('EvalActor!123');

      const riders: Array<{ id: string; token: string; capacity: number }> = [];
      const restaurants: Array<{ id: string; token: string }> = [];
      const customers: Array<{ id: string; token: string }> = [];

      database.transaction(() => {
        const insertUser = database.db.prepare(
          `INSERT INTO users (id, email, password_hash, name, role, capacity, lat, lng, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        );

        for (let i = 0; i < body.riders; i += 1) {
          const id = newId('rid');
          const email = `${id}@eval.tomato.live`;
          const name = `Eval Rider ${i + 1}`;
          // Small deterministic spread (~0.05–0.8 km) around `near`
          const angle = (i / Math.max(1, body.riders)) * Math.PI * 2;
          const jitter = 0.0005 + (i % 5) * 0.0004;
          const lat = Number((body.near.lat + Math.sin(angle) * jitter).toFixed(6));
          const lng = Number((body.near.lng + Math.cos(angle) * jitter).toFixed(6));

          insertUser.run(id, email, batchPasswordHash, name, 'rider', body.rider_capacity, lat, lng, now);
          const token = signToken({ sub: id, role: 'rider', email, name }, config.jwtSecret, config.jwtExpiresIn);
          riders.push({ id, token, capacity: body.rider_capacity });

          // Seed initial location near `near` so riders are online immediately;
          // subsequent POST /api/riders/:id/location pings overwrite this cleanly.
          locationStore.updateLocation(id, lat, lng, { speed_kmh: 25, timestampMs: now });
        }

        for (let i = 0; i < body.restaurants; i += 1) {
          const id = newId('rst');
          const email = `${id}@eval.tomato.live`;
          const name = `Eval Restaurant ${i + 1}`;
          const jitter = i * 0.0003;
          const lat = Number((body.near.lat + jitter).toFixed(6));
          const lng = Number((body.near.lng + jitter).toFixed(6));

          insertUser.run(id, email, batchPasswordHash, name, 'restaurant', 0, lat, lng, now);
          const token = signToken({ sub: id, role: 'restaurant', email, name }, config.jwtSecret, config.jwtExpiresIn);
          restaurants.push({ id, token });
        }

        for (let i = 0; i < body.customers; i += 1) {
          const id = newId('cus');
          const email = `${id}@eval.tomato.live`;
          const name = `Eval Customer ${i + 1}`;

          insertUser.run(id, email, batchPasswordHash, name, 'customer', 0, null, null, now);
          const token = signToken({ sub: id, role: 'customer', email, name }, config.jwtSecret, config.jwtExpiresIn);
          customers.push({ id, token });
        }
      });

      res.status(201).json({ riders, restaurants, customers });
    } catch (err) {
      next(err);
    }
  });

  return router;
}
