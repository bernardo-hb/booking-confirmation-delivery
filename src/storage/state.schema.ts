import { z } from 'zod';

export const CONFIRMATION_CODE_PATTERN = /^[a-z0-9]{5}$/;
export const RESERVATION_ID_PATTERN = /^[A-Za-z0-9._:-]+$/;
export const IDEMPOTENCY_KEY_PATTERN = /^[A-Za-z0-9._:-]+$/;

export const confirmationCodeSchema = z
  .string()
  .regex(CONFIRMATION_CODE_PATTERN);
export const reservationIdSchema = z
  .string()
  .trim()
  .min(1)
  .max(64)
  .regex(
    RESERVATION_ID_PATTERN,
    'reservationId may contain letters, digits, ".", "_", ":" and "-"',
  );
export const guestEmailSchema = z
  .string()
  .trim()
  .toLowerCase()
  .pipe(z.string().email().max(254));

export const deliveryStates = ['PENDING', 'SENT', 'ACKED', 'DEAD'] as const;
export const deliveryStateSchema = z.enum(deliveryStates);
export type DeliveryState = z.infer<typeof deliveryStateSchema>;

export const bookingSchema = z
  .object({
    id: z.string().min(1),
    reservationId: reservationIdSchema,
    guest: z.string().email().max(254),
    confirmationCode: confirmationCodeSchema,
    createdAt: z.string().datetime(),
  })
  .strict();
export type Booking = z.infer<typeof bookingSchema>;

export const deliverySchema = z
  .object({
    id: z.string().uuid(),
    bookingId: z.string().min(1),
    state: deliveryStateSchema,
    attempts: z.number().int().min(0),
    // null means unlimited retries until the guest acknowledges.
    maxAttempts: z.number().int().min(1).nullable(),
    nextAttemptAt: z.string().datetime(),
    attemptToken: z.string().uuid().nullable(),
    lastAttemptAt: z.string().datetime().nullable(),
    lastError: z.string().nullable(),
    createdAt: z.string().datetime(),
    updatedAt: z.string().datetime(),
    ackedAt: z.string().datetime().nullable(),
    deadAt: z.string().datetime().nullable(),
  })
  .strict();
export type Delivery = z.infer<typeof deliverySchema>;

// The confirmation code is delivered out-of-band, never through the POST
// response or an idempotency replay. This is the public booking shape.
export const publicBookingSchema = bookingSchema.omit({
  confirmationCode: true,
});
export type PublicBooking = z.infer<typeof publicBookingSchema>;

export const bookingResponseSchema = z
  .object({
    booking: publicBookingSchema,
  })
  .strict();
export type BookingResponse = z.infer<typeof bookingResponseSchema>;

export const idempotencyRecordSchema = z
  .object({
    keyHash: z.string().length(64),
    requestHash: z.string().length(64),
    responseStatus: z.literal(201),
    responseBody: bookingResponseSchema,
    bookingId: z.string().min(1),
    createdAt: z.string().datetime(),
  })
  .strict();
export type IdempotencyRecord = z.infer<typeof idempotencyRecordSchema>;

export const guestMessageSchema = z
  .object({
    deliveryId: z.string().uuid(),
    confirmationCode: confirmationCodeSchema,
    reservationId: reservationIdSchema,
    receivedAt: z.string().datetime(),
    receiptCount: z.number().int().min(1),
  })
  .strict();
export type GuestMessage = z.infer<typeof guestMessageSchema>;

export const appStateSchema = z
  .object({
    schemaVersion: z.literal(1),
    bookings: z.record(z.string(), bookingSchema),
    codes: z.record(z.string(), z.string()),
    reservations: z.record(z.string(), z.string()),
    deliveries: z.record(z.string(), deliverySchema),
    idempotency: z.record(z.string(), idempotencyRecordSchema),
    guestInbox: z.record(z.string(), guestMessageSchema),
  })
  .strict();
export type AppState = z.infer<typeof appStateSchema>;

export class StateInvariantError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'StateInvariantError';
  }
}

export function createEmptyState(): AppState {
  return {
    schemaVersion: 1,
    bookings: {},
    codes: {},
    reservations: {},
    deliveries: {},
    idempotency: {},
    guestInbox: {},
  };
}

/**
 * Checks cross-collection invariants that the structural schema cannot express.
 * Throws StateInvariantError on the first violation.
 */
export function assertStateInvariants(state: AppState): void {
  const fail = (message: string): never => {
    throw new StateInvariantError(message);
  };

  for (const [id, booking] of Object.entries(state.bookings)) {
    if (booking.id !== id) {
      fail(`booking key ${id} does not match booking.id ${booking.id}`);
    }
    if (state.codes[booking.confirmationCode] !== id) {
      fail(`booking ${id} is not indexed by its confirmationCode`);
    }
    if (state.reservations[booking.reservationId] !== id) {
      fail(`booking ${id} is not indexed by its reservationId`);
    }
  }

  for (const [code, bookingId] of Object.entries(state.codes)) {
    const booking = state.bookings[bookingId];
    if (!booking || booking.confirmationCode !== code) {
      fail(`codes index entry ${code} is dangling or inconsistent`);
    }
  }

  for (const [reservationId, bookingId] of Object.entries(state.reservations)) {
    const booking = state.bookings[bookingId];
    if (!booking || booking.reservationId !== reservationId) {
      fail(
        `reservations index entry ${reservationId} is dangling or inconsistent`,
      );
    }
  }

  for (const [id, delivery] of Object.entries(state.deliveries)) {
    if (delivery.id !== id) {
      fail(`delivery key ${id} does not match delivery.id ${delivery.id}`);
    }
    if (!state.bookings[delivery.bookingId]) {
      fail(`delivery ${id} references missing booking ${delivery.bookingId}`);
    }
  }

  for (const [keyHash, record] of Object.entries(state.idempotency)) {
    if (record.keyHash !== keyHash) {
      fail(`idempotency key ${keyHash} does not match record.keyHash`);
    }
    if (!state.bookings[record.bookingId]) {
      fail(`idempotency record ${keyHash} references missing booking`);
    }
  }

  for (const [deliveryId, message] of Object.entries(state.guestInbox)) {
    if (message.deliveryId !== deliveryId) {
      fail(`guestInbox key ${deliveryId} does not match message.deliveryId`);
    }
    if (!state.deliveries[deliveryId]) {
      fail(`guestInbox entry ${deliveryId} references missing delivery`);
    }
  }
}
