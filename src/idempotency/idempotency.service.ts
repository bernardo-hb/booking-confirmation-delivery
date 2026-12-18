import { createHash } from 'node:crypto';
import { Injectable } from '@nestjs/common';

export interface CanonicalBookingRequest {
  reservationId: string;
  guest: string;
}

@Injectable()
export class IdempotencyService {
  hashKey(key: string): string {
    return createHash('sha256').update(key, 'utf8').digest('hex');
  }

  /**
   * Hashes the normalized booking request with a fixed property order so that
   * JSON key order and email casing do not change the hash.
   */
  hashRequest(body: CanonicalBookingRequest): string {
    return createHash('sha256')
      .update(
        JSON.stringify({
          guest: body.guest,
          reservationId: body.reservationId,
        }),
        'utf8',
      )
      .digest('hex');
  }
}
