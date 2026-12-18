import { Injectable } from '@nestjs/common';
import { AppError } from '../common/errors/app-error';
import {
  CONFIRMATION_CODE_PATTERN,
  type Booking,
} from '../storage/state.schema';
import { UnitOfWork } from '../storage/unit-of-work';

export type BookingDetailsResponse = Booking;

@Injectable()
export class ConfirmationsService {
  constructor(private readonly uow: UnitOfWork) {}

  async getByCode(rawCode: unknown): Promise<BookingDetailsResponse> {
    try {
      if (
        typeof rawCode !== 'string' ||
        !CONFIRMATION_CODE_PATTERN.test(rawCode)
      ) {
        throw new AppError(
          'INVALID_CODE_FORMAT',
          'Confirmation code must be exactly 5 lowercase letters or digits',
        );
      }
      const code = rawCode;
      return await this.uow.read((state) => {
        const bookingId = state.codes[code];
        const booking = bookingId ? state.bookings[bookingId] : undefined;
        if (!booking) {
          throw new AppError('BOOKING_NOT_FOUND', 'Booking not found');
        }
        return {
          id: booking.id,
          reservationId: booking.reservationId,
          guest: booking.guest,
          confirmationCode: booking.confirmationCode,
          createdAt: booking.createdAt,
        };
      });
    } catch (error) {
      if (error instanceof AppError) {
        throw error;
      }
      throw new AppError(
        'INTERNAL_ERROR',
        'Failed to load booking',
        undefined,
        { cause: error },
      );
    }
  }
}
