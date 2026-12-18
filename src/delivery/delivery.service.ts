import { Injectable } from '@nestjs/common';
import { z } from 'zod';
import { AppError } from '../common/errors/app-error';
import { parseOrThrow } from '../common/validation/zod';
import type { Delivery } from '../storage/state.schema';
import { UnitOfWork } from '../storage/unit-of-work';
import type { AckResponse } from './delivery.types';

const deliveryIdSchema = z.string().uuid('deliveryId must be a UUID');

function toAckResponse(delivery: Delivery): AckResponse {
  return {
    deliveryId: delivery.id,
    state: 'ACKED',
    attempts: delivery.attempts,
    ackedAt: delivery.ackedAt ?? delivery.updatedAt,
  };
}

@Injectable()
export class DeliveryService {
  constructor(private readonly uow: UnitOfWork) {}

  /**
   * Idempotent acknowledgement used by both the HTTP endpoint and the
   * in-process guest channel. ACKED is a no-op; only SENT transitions.
   */
  async ack(rawDeliveryId: string): Promise<AckResponse> {
    try {
      const deliveryId = parseOrThrow(
        deliveryIdSchema,
        rawDeliveryId,
        'deliveryId must be a UUID',
      );
      return await this.uow.run((draft) => {
        const delivery = draft.deliveries[deliveryId];
        if (!delivery) {
          throw new AppError('DELIVERY_NOT_FOUND', 'Delivery not found');
        }
        if (delivery.state === 'ACKED') {
          return toAckResponse(delivery);
        }
        if (delivery.state === 'DEAD') {
          throw new AppError(
            'DELIVERY_DEAD',
            'Delivery is dead and cannot be acknowledged',
          );
        }
        if (delivery.state === 'PENDING') {
          throw new AppError(
            'DELIVERY_NOT_SENT',
            'Delivery has not been sent yet and cannot be acknowledged',
          );
        }
        const now = new Date().toISOString();
        delivery.state = 'ACKED';
        delivery.ackedAt = now;
        delivery.updatedAt = now;
        delivery.attemptToken = null;
        return toAckResponse(delivery);
      });
    } catch (error) {
      if (error instanceof AppError) {
        throw error;
      }
      throw new AppError(
        'INTERNAL_ERROR',
        'Failed to acknowledge delivery',
        undefined,
        {
          cause: error,
        },
      );
    }
  }
}
