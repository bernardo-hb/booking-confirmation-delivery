import { Controller, Get, Param, UseGuards } from '@nestjs/common';
import {
  ApiOperation,
  ApiParam,
  ApiResponse,
  ApiSecurity,
  ApiTags,
} from '@nestjs/swagger';
import { JwtAuthGuard } from '../auth/auth.guards';
import { apiError } from '../common/swagger/error-schema';
import {
  ConfirmationsService,
  type BookingDetailsResponse,
} from './confirmations.service';

@ApiTags('confirmations')
@Controller()
export class ConfirmationsController {
  constructor(private readonly confirmationsService: ConfirmationsService) {}

  @Get(':code')
  @UseGuards(JwtAuthGuard)
  @ApiSecurity('bearer')
  @ApiOperation({
    summary: 'Look up a booking by confirmation code',
    description:
      'Returns the booking details flat at the top level. Open by default; when AUTH_ENABLED=true, ' +
      'requires a JWT from POST /auth/token (scope bookings:read). Code format is validated before lookup.',
  })
  @ApiParam({
    name: 'code',
    required: true,
    description: 'Exactly 5 lowercase alphanumeric characters',
    schema: { type: 'string', pattern: '^[a-z0-9]{5}$', example: 'a9x2k' },
  })
  @ApiResponse({
    status: 200,
    description: 'Booking details',
    schema: {
      type: 'object',
      required: [
        'id',
        'reservationId',
        'guest',
        'confirmationCode',
        'createdAt',
      ],
      properties: {
        id: { type: 'string' },
        reservationId: { type: 'string' },
        guest: { type: 'string', format: 'email' },
        confirmationCode: { type: 'string', example: 'a9x2k' },
        createdAt: { type: 'string', format: 'date-time' },
      },
    },
  })
  @ApiResponse(apiError('INVALID_CODE_FORMAT'))
  @ApiResponse(apiError('AUTH_MISSING'))
  @ApiResponse(apiError('AUTH_TOKEN_INVALID'))
  @ApiResponse(apiError('AUTH_TOKEN_EXPIRED'))
  @ApiResponse(apiError('BOOKING_NOT_FOUND'))
  @ApiResponse(apiError('INTERNAL_ERROR'))
  @ApiResponse(apiError('STORAGE_NOT_INITIALIZED'))
  @ApiResponse(apiError('STORAGE_CORRUPT'))
  @ApiResponse(apiError('STORAGE_READ_FAILED'))
  async getByCode(
    @Param('code') code: string,
  ): Promise<BookingDetailsResponse> {
    return this.confirmationsService.getByCode(code);
  }
}
