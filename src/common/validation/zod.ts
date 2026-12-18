import { z } from 'zod';
import { AppError, type ValidationIssue } from '../errors/app-error';

export function zodIssuesToDetails(issues: z.ZodIssue[]): ValidationIssue[] {
  return issues.map((issue) => ({
    path: issue.path.length > 0 ? issue.path.join('.') : '(root)',
    message: issue.message,
  }));
}

/**
 * Runs a Zod schema and converts failures into a typed VALIDATION_ERROR.
 * Raw input values are never echoed in details.
 */
export function parseOrThrow<TSchema extends z.ZodTypeAny>(
  schema: TSchema,
  data: unknown,
  message?: string,
): z.infer<TSchema> {
  const result = schema.safeParse(data);
  if (!result.success) {
    throw new AppError(
      'VALIDATION_ERROR',
      message,
      zodIssuesToDetails(result.error.issues),
    );
  }
  return result.data as z.infer<TSchema>;
}
