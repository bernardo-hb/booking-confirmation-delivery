export const ERROR_DEFINITIONS = {
  VALIDATION_ERROR: { status: 400, message: 'Request validation failed' },
  INVALID_JSON: { status: 400, message: 'Request body is not valid JSON' },
  MISSING_IDEMPOTENCY_KEY: {
    status: 400,
    message: 'Idempotency-Key header is required',
  },
  INVALID_IDEMPOTENCY_KEY: {
    status: 400,
    message: 'Idempotency-Key header is invalid',
  },
  INVALID_CODE_FORMAT: {
    status: 400,
    message: 'Confirmation code must be 5 lowercase alphanumeric characters',
  },

  AUTH_MISSING: {
    status: 401,
    message: 'Authentication credentials are missing',
  },
  AUTH_INVALID_API_KEY: { status: 401, message: 'API key is invalid' },
  AUTH_TOKEN_INVALID: { status: 401, message: 'Access token is invalid' },
  AUTH_TOKEN_EXPIRED: { status: 401, message: 'Access token has expired' },

  AUTH_DISABLED: { status: 404, message: 'Authentication is disabled' },

  BOOKING_NOT_FOUND: { status: 404, message: 'Booking not found' },
  DELIVERY_NOT_FOUND: { status: 404, message: 'Delivery not found' },
  ROUTE_NOT_FOUND: { status: 404, message: 'Route not found' },

  RESERVATION_ALREADY_BOOKED: {
    status: 409,
    message: 'A booking already exists for this reservationId',
  },
  DELIVERY_NOT_SENT: {
    status: 409,
    message: 'Delivery has not been sent yet and cannot be acknowledged',
  },
  DELIVERY_DEAD: {
    status: 409,
    message: 'Delivery is dead and cannot be acknowledged',
  },

  PAYLOAD_TOO_LARGE: { status: 413, message: 'Request body is too large' },
  IDEMPOTENCY_KEY_CONFLICT: {
    status: 422,
    message: 'Idempotency-Key was already used with a different request body',
  },

  RATE_LIMITED: { status: 429, message: 'Too many requests' },

  STORAGE_WRITE_FAILED: { status: 500, message: 'Failed to persist state' },
  CODE_GENERATION_FAILED: {
    status: 500,
    message: 'Could not generate a unique confirmation code',
  },
  INTERNAL_ERROR: { status: 500, message: 'Internal server error' },

  STORAGE_NOT_INITIALIZED: {
    status: 503,
    message: 'Storage file has not been initialized',
  },
  STORAGE_CORRUPT: {
    status: 503,
    message: 'Storage file is corrupt or invalid',
  },
  STORAGE_READ_FAILED: {
    status: 503,
    message: 'Storage file could not be read',
  },
} as const satisfies Record<string, { status: number; message: string }>;

export type ErrorCode = keyof typeof ERROR_DEFINITIONS;

export interface ValidationIssue {
  path: string;
  message: string;
}

/**
 * The single typed error used by services, guards, validation and storage.
 * captureStackTrace(this, new.target) makes the first stack frame the call site
 * that raised the error, which the error envelope reports as file/line.
 */
export class AppError extends Error {
  readonly code: ErrorCode;
  readonly status: number;
  readonly details?: unknown;

  constructor(
    code: ErrorCode,
    message?: string,
    details?: unknown,
    options?: { cause?: unknown },
  ) {
    const definition = ERROR_DEFINITIONS[code];
    super(
      message ?? definition.message,
      options?.cause !== undefined ? { cause: options.cause } : undefined,
    );
    this.name = 'AppError';
    this.code = code;
    this.status = definition.status;
    this.details = details;
    if (Error.captureStackTrace) {
      Error.captureStackTrace(this, new.target);
    }
  }
}

export function isAppError(error: unknown): error is AppError {
  return error instanceof AppError;
}
