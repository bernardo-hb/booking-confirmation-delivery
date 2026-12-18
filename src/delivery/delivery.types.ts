import type { Delivery } from '../storage/state.schema';

export interface AckResponse {
  deliveryId: string;
  state: 'ACKED';
  attempts: number;
  ackedAt: string;
}

export function createPendingDelivery(input: {
  id: string;
  bookingId: string;
  maxAttempts: number | null;
  now: string;
}): Delivery {
  return {
    id: input.id,
    bookingId: input.bookingId,
    state: 'PENDING',
    attempts: 0,
    maxAttempts: input.maxAttempts,
    nextAttemptAt: input.now,
    attemptToken: null,
    lastAttemptAt: null,
    lastError: null,
    createdAt: input.now,
    updatedAt: input.now,
    ackedAt: null,
    deadAt: null,
  };
}
