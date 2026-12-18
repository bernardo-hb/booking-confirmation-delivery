import {
  Body,
  Controller,
  Headers,
  HttpCode,
  Post,
  Res,
  UseGuards,
} from '@nestjs/common';
import {
  ApiBody,
  ApiHeader,
  ApiOperation,
  ApiResponse,
  ApiSecurity,
  ApiTags,
} from '@nestjs/swagger';
import type { Response } from 'express';
import { ApiKeyGuard } from '../auth/auth.guards';
import { apiError } from '../common/swagger/error-schema';
import type { BookingResponse } from '../storage/state.schema';
import { ApiKeyThrottlerGuard } from './api-key-throttler.guard';
import { BookingsService } from './bookings.service';

@ApiTags('bookings')
@Controller('bookings')
export class BookingsController {
  constructor(private readonly bookingsService: BookingsService) {}

  @Post()
  @HttpCode(201)
  @UseGuards(ApiKeyGuard, ApiKeyThrottlerGuard)
  @ApiSecurity('apiKey')
  @ApiOperation({
    summary: 'Create a booking and queue its out-of-band confirmation delivery',
    description:
      'The confirmation code is delivered out-of-band and is never returned by this endpoint. ' +
      'Open by default: X-API-Key is only enforced when AUTH_ENABLED=true. Idempotency-Key is optional ' +
      'by default (required when IDEMPOTENCY_REQUIRED=true): same key + same canonical body returns the ' +
      'stored 201 response (header Idempotency-Replayed: true); same key + different body returns 422. ' +
      'The response never includes the confirmation code, delivery payload, or delivery id.',
  })
  @ApiHeader({
    name: 'Idempotency-Key',
    required: false,
    description:
      'Optional by default; required when IDEMPOTENCY_REQUIRED=true. 1-128 characters from [A-Za-z0-9._:-].',
    schema: { type: 'string', example: 'create-res-1-attempt-1' },
  })
  @ApiBody({
    schema: {
      type: 'object',
      required: ['reservationId', 'guest'],
      additionalProperties: false,
      properties: {
        reservationId: { type: 'string', example: 'res-1001' },
        guest: {
          type: 'string',
          format: 'email',
          example: 'guest@example.com',
        },
      },
    },
  })
  @ApiResponse({
    status: 201,
    description: 'Booking created (or replayed from the idempotency record)',
    schema: {
      type: 'object',
      required: ['booking'],
      properties: {
        booking: {
          type: 'object',
          required: ['id', 'reservationId', 'guest', 'createdAt'],
          properties: {
            id: {
              type: 'string',
              example: 'bkg_00000000-0000-4000-8000-000000000000',
            },
            reservationId: { type: 'string', example: 'res-1001' },
            guest: {
              type: 'string',
              format: 'email',
              example: 'guest@example.com',
            },
            createdAt: { type: 'string', format: 'date-time' },
          },
        },
      },
    },
  })
  @ApiResponse(apiError('VALIDATION_ERROR'))
  @ApiResponse(apiError('INVALID_JSON'))
  @ApiResponse(apiError('MISSING_IDEMPOTENCY_KEY'))
  @ApiResponse(apiError('INVALID_IDEMPOTENCY_KEY'))
  @ApiResponse(apiError('AUTH_MISSING'))
  @ApiResponse(apiError('AUTH_INVALID_API_KEY'))
  @ApiResponse(apiError('RESERVATION_ALREADY_BOOKED'))
  @ApiResponse(apiError('PAYLOAD_TOO_LARGE'))
  @ApiResponse(apiError('IDEMPOTENCY_KEY_CONFLICT'))
  @ApiResponse(apiError('RATE_LIMITED'))
  @ApiResponse(apiError('STORAGE_WRITE_FAILED'))
  @ApiResponse(apiError('CODE_GENERATION_FAILED'))
  @ApiResponse(apiError('INTERNAL_ERROR'))
  @ApiResponse(apiError('STORAGE_NOT_INITIALIZED'))
  @ApiResponse(apiError('STORAGE_CORRUPT'))
  @ApiResponse(apiError('STORAGE_READ_FAILED'))
  async create(
    @Body() body: unknown,
    @Headers('idempotency-key') idempotencyKey: string | undefined,
    @Res({ passthrough: true }) res: Response,
  ): Promise<BookingResponse> {
    const result = await this.bookingsService.create(body, idempotencyKey);
    if (result.replayed) {
      res.setHeader('Idempotency-Replayed', 'true');
    }
    return result.response;
  }
}
