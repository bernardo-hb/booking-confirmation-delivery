import { randomInt, randomUUID } from 'node:crypto';
import { Inject, Injectable } from '@nestjs/common';
import type { AppConfig } from '../config/app-config';
import { APP_CONFIG } from '../common/common.tokens';
import { AppError } from '../common/errors/app-error';
import { KeyedMutex } from '../common/mutex/keyed-mutex';
import { parseOrThrow } from '../common/validation/zod';
import { createPendingDelivery } from '../delivery/delivery.types';
import { IdempotencyService } from '../idempotency/idempotency.service';
import type {
  AppState,
  Booking,
  BookingResponse,
} from '../storage/state.schema';
import { UnitOfWork } from '../storage/unit-of-work';
import {
  createBookingSchema,
  parseIdempotencyKeyHeader,
  type CreateBookingInput,
} from './bookings.schemas';

const CODE_ALPHABET = 'abcdefghijklmnopqrstuvwxyz0123456789';
const CODE_LENGTH = 5;
const MAX_CODE_GENERATION_ATTEMPTS = 50;
const CODE_GENERATION_LOCK_KEY = 'confirmation-code';

export interface CreateBookingResult {
  response: BookingResponse;
  replayed: boolean;
}

@Injectable()
export class BookingsService {
  constructor(
    private readonly uow: UnitOfWork,
    private readonly mutex: KeyedMutex,
    private readonly idempotency: IdempotencyService,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
  ) {}

  async create(
    rawBody: unknown,
    rawIdempotencyKey: string | undefined,
  ): Promise<CreateBookingResult> {
    try {
      // Idempotency is opt-in by default so the core booking API works without
      // extra headers; when supplied (or IDEMPOTENCY_REQUIRED=true) it is
      // validated and applied with the full replay/conflict semantics.
      let idempotencyKey: string | undefined;
      if (rawIdempotencyKey === undefined && !this.config.idempotencyRequired) {
        idempotencyKey = undefined;
      } else {
        idempotencyKey = parseIdempotencyKeyHeader(rawIdempotencyKey);
      }
      const input = parseOrThrow(
        createBookingSchema,
        rawBody,
        'Request body is invalid',
      );

      if (idempotencyKey === undefined) {
        const created = await this.uow.run((draft) =>
          this.createInDraft(draft, input),
        );
        return { response: created.response, replayed: false };
      }

      const keyHash = this.idempotency.hashKey(idempotencyKey);
      const requestHash = this.idempotency.hashRequest(input);

      return await this.mutex.runExclusive(`idem:${keyHash}`, async () => {
        return this.uow.run(async (draft) => {
          const existing = draft.idempotency[keyHash];
          if (existing) {
            if (existing.requestHash !== requestHash) {
              throw new AppError(
                'IDEMPOTENCY_KEY_CONFLICT',
                'Idempotency-Key was already used with a different request body',
              );
            }
            return { response: existing.responseBody, replayed: true };
          }

          const created = await this.createInDraft(draft, input);
          draft.idempotency[keyHash] = {
            keyHash,
            requestHash,
            responseStatus: 201,
            responseBody: created.response,
            bookingId: created.bookingId,
            createdAt: new Date().toISOString(),
          };

          return { response: created.response, replayed: false };
        });
      });
    } catch (error) {
      if (error instanceof AppError) {
        throw error;
      }
      throw new AppError(
        'INTERNAL_ERROR',
        'Failed to create booking',
        undefined,
        {
          cause: error,
        },
      );
    }
  }

  private async createInDraft(
    draft: AppState,
    input: CreateBookingInput,
  ): Promise<{ response: BookingResponse; bookingId: string }> {
    if (draft.reservations[input.reservationId]) {
      throw new AppError(
        'RESERVATION_ALREADY_BOOKED',
        'A booking already exists for this reservationId',
      );
    }

    const confirmationCode = await this.mutex.runExclusive(
      CODE_GENERATION_LOCK_KEY,
      () => this.generateUniqueCode(draft),
    );

    const now = new Date().toISOString();
    const bookingId = `bkg_${randomUUID()}`;
    const deliveryId = randomUUID();
    const booking: Booking = {
      id: bookingId,
      reservationId: input.reservationId,
      guest: input.guest,
      confirmationCode,
      createdAt: now,
    };
    const response: BookingResponse = {
      booking: {
        id: booking.id,
        reservationId: booking.reservationId,
        guest: booking.guest,
        createdAt: booking.createdAt,
      },
    };

    draft.bookings[bookingId] = booking;
    draft.codes[confirmationCode] = bookingId;
    draft.reservations[input.reservationId] = bookingId;
    draft.deliveries[deliveryId] = createPendingDelivery({
      id: deliveryId,
      bookingId,
      maxAttempts: this.config.maxDeliveryAttempts,
      now,
    });

    return { response, bookingId };
  }

  private generateUniqueCode(draft: AppState): string {
    for (
      let attempt = 0;
      attempt < MAX_CODE_GENERATION_ATTEMPTS;
      attempt += 1
    ) {
      let candidate = '';
      for (let i = 0; i < CODE_LENGTH; i += 1) {
        candidate += CODE_ALPHABET[randomInt(CODE_ALPHABET.length)];
      }
      if (!draft.codes[candidate]) {
        return candidate;
      }
    }
    throw new AppError(
      'CODE_GENERATION_FAILED',
      'Could not generate a unique confirmation code, please retry',
    );
  }
}
