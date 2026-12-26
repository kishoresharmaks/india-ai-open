import { Router } from 'express';
import { z } from 'zod';
import type { AppConfig } from '../config.js';
import type { AppDatabase } from '../db/database.js';
import { AppError } from '../errors.js';
import { createAuthMiddleware, signToken } from '../middleware/auth.js';
import { parseWithSchema } from '../middleware/validate.js';
import type { UserRecord } from '../types.js';
import { hashPassword, newId, verifyPassword } from '../utils/crypto.js';

const registerSchema = z.object({
  email: z.string().email(),
  password: z.string().min(6).max(128),
  name: z.string().min(1).max(120),
  role: z.enum(['customer', 'restaurant', 'rider', 'admin']).default('customer'),
  capacity: z.number().int().min(1).max(10).optional(),
  lat: z.number().min(-90).max(90).optional(),
  lng: z.number().min(-180).max(180).optional(),
});

const loginSchema = z.object({
  email: z.string().email(),
  password: z.string().min(1),
});

export function createAuthRouter(database: AppDatabase, config: AppConfig): Router {
  const router = Router();
  const requireAuth = createAuthMiddleware(config.jwtSecret);

  router.post('/register', (req, res, next) => {
    try {
      const body = parseWithSchema(registerSchema, req.body);
      const email = body.email.toLowerCase().trim();

      const existing = database.db
        .prepare('SELECT id FROM users WHERE email = ?')
        .get(email) as unknown as { id: string } | undefined;

      if (existing) {
        throw new AppError(409, 'EMAIL_EXISTS', `User with email '${email}' already exists`);
      }

      const id = newId(body.role.slice(0, 3));
      const now = Date.now();
      const capacity = body.role === 'rider' ? (body.capacity ?? 2) : 0;

      database.db
        .prepare(
          `INSERT INTO users (id, email, password_hash, name, role, capacity, lat, lng, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          id,
          email,
          hashPassword(body.password),
          body.name.trim(),
          body.role,
          capacity,
          body.lat ?? null,
          body.lng ?? null,
          now,
        );

      const token = signToken(
        { sub: id, role: body.role, email, name: body.name.trim() },
        config.jwtSecret,
        config.jwtExpiresIn,
      );

      res.status(201).json({
        user: { id, email, name: body.name.trim(), role: body.role, capacity },
        token,
      });
    } catch (err) {
      next(err);
    }
  });

  router.post('/login', (req, res, next) => {
    try {
      const body = parseWithSchema(loginSchema, req.body);
      const email = body.email.toLowerCase().trim();

      const user = database.db
        .prepare('SELECT * FROM users WHERE email = ?')
        .get(email) as unknown as UserRecord | undefined;

      if (!user || !verifyPassword(body.password, user.password_hash)) {
        throw new AppError(401, 'INVALID_CREDENTIALS', 'Invalid email or password');
      }

      const token = signToken(
        { sub: user.id, role: user.role, email: user.email, name: user.name },
        config.jwtSecret,
        config.jwtExpiresIn,
      );

      res.json({
        user: {
          id: user.id,
          email: user.email,
          name: user.name,
          role: user.role,
          capacity: user.capacity,
        },
        token,
      });
    } catch (err) {
      next(err);
    }
  });

  router.get('/me', requireAuth, (req, res, next) => {
    try {
      const user = database.db
        .prepare('SELECT id, email, name, role, capacity, lat, lng, created_at FROM users WHERE id = ?')
        .get(req.user!.sub) as unknown as Omit<UserRecord, 'password_hash'> | undefined;

      if (!user) {
        throw new AppError(404, 'USER_NOT_FOUND', 'User not found');
      }
      res.json({ user });
    } catch (err) {
      next(err);
    }
  });

  return router;
}
