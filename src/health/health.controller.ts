import { Controller, Get } from '@nestjs/common';
import { ApiOperation, ApiResponse, ApiTags } from '@nestjs/swagger';
import { apiError } from '../common/swagger/error-schema';
import { HealthService, type HealthResponse } from './health.service';

@ApiTags('health')
@Controller('health')
export class HealthController {
  constructor(private readonly healthService: HealthService) {}

  @Get()
  @ApiOperation({
    summary: 'Process and storage health with delivery counts',
    description:
      'No authentication. Returns 503 with the standard error envelope when the storage file is unreadable.',
  })
  @ApiResponse({
    status: 200,
    description: 'Service is healthy',
    schema: {
      type: 'object',
      required: ['status', 'uptimeSeconds', 'storage', 'deliveries'],
      properties: {
        status: { type: 'string', example: 'ok' },
        uptimeSeconds: { type: 'number', example: 12.3 },
        storage: {
          type: 'object',
          properties: { readable: { type: 'boolean', example: true } },
        },
        deliveries: {
          type: 'object',
          properties: {
            pending: { type: 'integer', example: 1 },
            dead: { type: 'integer', example: 0 },
          },
        },
      },
    },
  })
  @ApiResponse(apiError('STORAGE_NOT_INITIALIZED'))
  @ApiResponse(apiError('STORAGE_CORRUPT'))
  @ApiResponse(apiError('STORAGE_READ_FAILED'))
  async check(): Promise<HealthResponse> {
    return this.healthService.check();
  }
}
