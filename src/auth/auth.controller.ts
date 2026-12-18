import { Body, Controller, HttpCode, Post } from '@nestjs/common';
import { ApiBody, ApiOperation, ApiResponse, ApiTags } from '@nestjs/swagger';
import { apiError } from '../common/swagger/error-schema';
import { AuthService, type TokenResponse } from './auth.service';

@ApiTags('auth')
@Controller('auth')
export class AuthController {
  constructor(private readonly authService: AuthService) {}

  @Post('token')
  @HttpCode(201)
  @ApiOperation({
    summary: 'Exchange the API key for a short-lived JWT',
    description:
      'Optional auth extra: disabled by default (AUTH_ENABLED=false) and returns 404 AUTH_DISABLED. ' +
      'When AUTH_ENABLED=true, the returned bearer token authorizes GET /{code}; paste it into Swagger Authorize.',
  })
  @ApiBody({
    schema: {
      type: 'object',
      required: ['apiKey'],
      additionalProperties: false,
      properties: {
        apiKey: { type: 'string', example: 'bk_replace_with_your_seeded_key' },
      },
    },
  })
  @ApiResponse({
    status: 201,
    description: 'Access token issued',
    schema: {
      type: 'object',
      required: ['accessToken', 'tokenType', 'expiresIn'],
      properties: {
        accessToken: { type: 'string', example: 'eyJhbGciOiJIUzI1NiIs...' },
        tokenType: { type: 'string', example: 'Bearer' },
        expiresIn: { type: 'integer', example: 900 },
      },
    },
  })
  @ApiResponse(apiError('VALIDATION_ERROR'))
  @ApiResponse(apiError('AUTH_INVALID_API_KEY'))
  @ApiResponse(apiError('AUTH_DISABLED'))
  @ApiResponse(apiError('INTERNAL_ERROR'))
  async token(@Body() body: unknown): Promise<TokenResponse> {
    return this.authService.issueToken(body);
  }
}
