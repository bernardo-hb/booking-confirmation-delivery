import { ERROR_DEFINITIONS, type ErrorCode } from '../errors/app-error';

export function errorResponseSchema(code: ErrorCode, message?: string) {
  return {
    type: 'object',
    required: ['error'],
    properties: {
      error: {
        type: 'object',
        required: ['code', 'message', 'requestId'],
        properties: {
          code: { type: 'string', example: code },
          message: {
            type: 'string',
            example: message ?? ERROR_DEFINITIONS[code].message,
          },
          file: { type: 'string', example: 'src/bookings/bookings.service.ts' },
          line: { type: 'integer', example: 42 },
          requestId: {
            type: 'string',
            example: 'req_00000000-0000-4000-8000-000000000000',
          },
          details: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                path: { type: 'string' },
                message: { type: 'string' },
              },
            },
          },
        },
      },
    },
  };
}

export function apiError(code: ErrorCode, description?: string) {
  return {
    status: ERROR_DEFINITIONS[code].status,
    description: description ?? ERROR_DEFINITIONS[code].message,
    schema: errorResponseSchema(code),
  };
}
