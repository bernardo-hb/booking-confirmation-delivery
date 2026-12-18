import { z } from 'zod';
import { AppError } from '../common/errors/app-error';
import {
  guestEmailSchema,
  IDEMPOTENCY_KEY_PATTERN,
  reservationIdSchema,
} from '../storage/state.schema';

export const createBookingSchema = z
  .object({
    reservationId: reservationIdSchema,
    guest: guestEmailSchema,
  })
  .strict();

export type CreateBookingInput = z.infer<typeof createBookingSchema>;

export function parseIdempotencyKeyHeader(raw: string | undefined): string {
  if (raw === undefined || raw.length === 0) {
    throw new AppError(
      'MISSING_IDEMPOTENCY_KEY',
      'Idempotency-Key header is required',
    );
  }
  if (raw.length > 128 || !IDEMPOTENCY_KEY_PATTERN.test(raw)) {
    throw new AppError(
      'INVALID_IDEMPOTENCY_KEY',
      'Idempotency-Key must be 1-128 characters from [A-Za-z0-9._:-]',
    );
  }
  return raw;
}
