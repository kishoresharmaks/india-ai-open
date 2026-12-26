import { ZodError, type z } from 'zod';
import { AppError } from '../errors.js';

export function parseWithSchema<T extends z.ZodTypeAny>(schema: T, input: unknown): z.output<T> {
  try {
    return schema.parse(input) as z.output<T>;
  } catch (err) {
    if (err instanceof ZodError) {
      const details = err.issues.map((issue) => ({
        path: issue.path.join('.'),
        message: issue.message,
      }));
      throw new AppError(400, 'VALIDATION_ERROR', 'Request validation failed', details);
    }
    throw err;
  }
}
