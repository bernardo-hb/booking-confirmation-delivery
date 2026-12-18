import { Controller, HttpCode, Param, Post } from '@nestjs/common';
import { ApiOperation, ApiParam, ApiResponse, ApiTags } from '@nestjs/swagger';
import { apiError } from '../common/swagger/error-schema';
import { DeliveryService } from './delivery.service';
import type { AckResponse } from './delivery.types';

@ApiTags('deliveries')
@Controller('deliveries')
export class DeliveryController {
  constructor(private readonly deliveryService: DeliveryService) {}

  @Post(':deliveryId/ack')
  @HttpCode(200)
  @ApiOperation({
    summary: 'Acknowledge a delivery',
    description:
      'Idempotent. Transitions SENT to ACKED; a repeated ACK on ACKED is a no-op. ' +
      'In manual guest mode this is how the evaluator acts as the guest. ' +
      'No authentication: the random deliveryId is the capability.',
  })
  @ApiParam({
    name: 'deliveryId',
    required: true,
    schema: { type: 'string', format: 'uuid' },
  })
  @ApiResponse({
    status: 200,
    description: 'Delivery is acknowledged (or was already acknowledged)',
    schema: {
      type: 'object',
      required: ['deliveryId', 'state', 'attempts', 'ackedAt'],
      properties: {
        deliveryId: { type: 'string', format: 'uuid' },
        state: { type: 'string', example: 'ACKED' },
        attempts: { type: 'integer', example: 1 },
        ackedAt: { type: 'string', format: 'date-time' },
      },
    },
  })
  @ApiResponse(apiError('VALIDATION_ERROR', 'deliveryId is not a UUID'))
  @ApiResponse(apiError('DELIVERY_NOT_FOUND'))
  @ApiResponse(apiError('DELIVERY_NOT_SENT'))
  @ApiResponse(apiError('DELIVERY_DEAD'))
  async ack(@Param('deliveryId') deliveryId: string): Promise<AckResponse> {
    return this.deliveryService.ack(deliveryId);
  }
}
