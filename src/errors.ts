import type { Request, Response, NextFunction } from 'express';

export class AppError extends Error {
  public readonly statusCode: number;
  public readonly code: string;
  public readonly details?: unknown;

  constructor(statusCode: number, code: string, message: string, details?: unknown) {
    super(message);
    this.name = 'AppError';
    this.statusCode = statusCode;
    this.code = code;
    this.details = details;
  }
}

export function errorResponse(
  res: Response,
  statusCode: number,
  code: string,
  message: string,
  details?: unknown,
): Response {
  const requestId = res.getHeader('X-Request-Id');
  return res.status(statusCode).json({
    error: {
      code,
      message,
      ...(details !== undefined ? { details } : {}),
      requestId: typeof requestId === 'string' ? requestId : undefined,
    },
  });
}

export function notFoundHandler(req: Request, res: Response): void {
  errorResponse(res, 404, 'ROUTE_NOT_FOUND', `Route ${req.method} ${req.originalUrl} not found`);
}

export function errorHandler(err: unknown, _req: Request, res: Response, _next: NextFunction): void {
  if (err instanceof AppError) {
    errorResponse(res, err.statusCode, err.code, err.message, err.details);
    return;
  }

  // Handle malformed JSON from express.json()
  if (
    typeof err === 'object' &&
    err !== null &&
    'status' in err &&
    (err as { status?: number }).status === 400 &&
    'body' in err
  ) {
    errorResponse(res, 400, 'INVALID_JSON', 'Request body contains malformed JSON');
    return;
  }

  const message = err instanceof Error ? err.message : 'An unexpected internal error occurred';
  console.error('[ERROR]', err);
  errorResponse(res, 500, 'INTERNAL_ERROR', process.env.NODE_ENV === 'production' ? 'Internal server error' : message);
}
