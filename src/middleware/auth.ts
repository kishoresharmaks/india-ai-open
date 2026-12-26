import jwt from 'jsonwebtoken';
import type { Request, Response, NextFunction, RequestHandler } from 'express';
import { AppError } from '../errors.js';
import type { JwtPayload, UserRole } from '../types.js';

declare global {
  namespace Express {
    interface Request {
      user?: JwtPayload;
      rawBody?: Buffer;
    }
  }
}

export function signToken(
  payload: Omit<JwtPayload, 'iat' | 'exp'>,
  secret: string,
  expiresIn: string,
): string {
  return jwt.sign(payload, secret, {
    expiresIn: expiresIn as jwt.SignOptions['expiresIn'],
  });
}

export function verifyToken(token: string, secret: string): JwtPayload {
  try {
    const decoded = jwt.verify(token, secret);
    if (typeof decoded !== 'object' || decoded === null || typeof decoded.sub !== 'string') {
      throw new AppError(401, 'INVALID_TOKEN', 'Authentication token is invalid');
    }
    return decoded as JwtPayload;
  } catch (err) {
    if (err instanceof AppError) throw err;
    throw new AppError(401, 'INVALID_TOKEN', 'Authentication token is invalid or expired');
  }
}

function extractToken(req: Request, allowQueryToken: boolean): string | null {
  const authHeader = req.header('authorization');
  if (authHeader && authHeader.toLowerCase().startsWith('bearer ')) {
    const token = authHeader.slice(7).trim();
    if (token.length > 0) return token;
  }
  if (allowQueryToken && typeof req.query.token === 'string' && req.query.token.trim().length > 0) {
    return req.query.token.trim();
  }
  return null;
}

export function createAuthMiddleware(jwtSecret: string, options: { allowQueryToken?: boolean } = {}): RequestHandler {
  return (req: Request, _res: Response, next: NextFunction): void => {
    const token = extractToken(req, options.allowQueryToken === true);
    if (!token) {
      next(new AppError(401, 'UNAUTHORIZED', 'Missing Bearer authentication token'));
      return;
    }
    try {
      req.user = verifyToken(token, jwtSecret);
      next();
    } catch (err) {
      next(err);
    }
  };
}

export function requireRole(...roles: UserRole[]): RequestHandler {
  return (req: Request, _res: Response, next: NextFunction): void => {
    if (!req.user) {
      next(new AppError(401, 'UNAUTHORIZED', 'Authentication required'));
      return;
    }
    if (!roles.includes(req.user.role)) {
      next(
        new AppError(
          403,
          'FORBIDDEN',
          `Role '${req.user.role}' is not permitted to perform this action. Required: ${roles.join(', ')}`,
        ),
      );
      return;
    }
    next();
  };
}
