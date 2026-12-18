import { z } from 'zod';

export const JWT_ISSUER = 'booking-confirmation-delivery';
export const JWT_AUDIENCE = 'booking-api';
export const JWT_SCOPE = 'bookings:read';

export type NodeEnv = 'development' | 'test' | 'production';
export type GuestMode = 'auto' | 'manual';
export type LogLevel = 'debug' | 'info' | 'warn' | 'error';
export type StorageFailpoint = 'beforeRenameOnce';

export interface AppConfig {
  nodeEnv: NodeEnv;
  port: number;
  storageFile: string;
  authEnabled: boolean;
  idempotencyRequired: boolean;
  apiKey: string;
  jwtSecret: string;
  jwtTtlSeconds: number;
  /** null means retry indefinitely until delivered and acknowledged. */
  maxDeliveryAttempts: number | null;
  deliveryBackoffBaseMs: number;
  deliveryBackoffMaxMs: number;
  deliveryAckTimeoutMs: number;
  deliveryPollIntervalMs: number;
  deliveryWorkerEnabled: boolean;
  guestMode: GuestMode;
  logLevel: LogLevel;
  rateLimitEnabled: boolean;
  rateLimitLimit: number;
  rateLimitTtlMs: number;
  storageFailpoint?: StorageFailpoint;
}

const booleanString = z
  .enum(['true', 'false'])
  .transform((value) => value === 'true');

const envObjectSchema = z.object({
  NODE_ENV: z
    .enum(['development', 'test', 'production'])
    .default('development'),
  PORT: z.coerce.number().int().min(0).max(65535).default(3000),
  STORAGE_FILE: z.string().min(1).default('./data/state.json'),
  AUTH_ENABLED: booleanString.default('false'),
  IDEMPOTENCY_REQUIRED: booleanString.default('false'),
  API_KEY: z
    .string()
    .min(16, 'API_KEY must be at least 16 characters')
    .optional(),
  JWT_SECRET: z
    .string()
    .min(32, 'JWT_SECRET must be at least 32 characters')
    .optional(),
  JWT_TTL_SECONDS: z.coerce.number().int().min(1).max(86400).default(900),
  // 0 means unlimited retries until delivered and acknowledged.
  MAX_DELIVERY_ATTEMPTS: z.coerce.number().int().min(0).max(1000).default(0),
  DELIVERY_BACKOFF_BASE_MS: z.coerce
    .number()
    .int()
    .min(1)
    .max(600000)
    .default(500),
  DELIVERY_BACKOFF_MAX_MS: z.coerce
    .number()
    .int()
    .min(1)
    .max(3600000)
    .default(30000),
  DELIVERY_ACK_TIMEOUT_MS: z.coerce
    .number()
    .int()
    .min(1)
    .max(3600000)
    .default(30000),
  DELIVERY_POLL_INTERVAL_MS: z.coerce
    .number()
    .int()
    .min(1)
    .max(600000)
    .default(500),
  DELIVERY_WORKER_ENABLED: booleanString.default('true'),
  GUEST_MODE: z.enum(['auto', 'manual']).default('auto'),
  LOG_LEVEL: z.enum(['debug', 'info', 'warn', 'error']).default('info'),
  RATE_LIMIT_ENABLED: booleanString.default('false'),
  RATE_LIMIT_LIMIT: z.coerce.number().int().min(1).max(100000).default(10),
  RATE_LIMIT_TTL_MS: z.coerce.number().int().min(1).max(3600000).default(60000),
  STORAGE_FAILPOINT: z.enum(['beforeRenameOnce']).optional(),
});

const envSchema = envObjectSchema.superRefine((value, ctx) => {
  if (value.AUTH_ENABLED) {
    if (!value.API_KEY) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['API_KEY'],
        message: 'API_KEY is required when AUTH_ENABLED=true',
      });
    }
    if (!value.JWT_SECRET) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['JWT_SECRET'],
        message: 'JWT_SECRET is required when AUTH_ENABLED=true',
      });
    }
  }
  if (value.DELIVERY_BACKOFF_MAX_MS < value.DELIVERY_BACKOFF_BASE_MS) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['DELIVERY_BACKOFF_MAX_MS'],
      message:
        'DELIVERY_BACKOFF_MAX_MS must be greater than or equal to DELIVERY_BACKOFF_BASE_MS',
    });
  }
  if (value.STORAGE_FAILPOINT && value.NODE_ENV !== 'test') {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['STORAGE_FAILPOINT'],
      message: 'STORAGE_FAILPOINT is only allowed when NODE_ENV=test',
    });
  }
});

export class ConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ConfigError';
  }
}

/**
 * Parses and validates environment variables into AppConfig.
 * Throws ConfigError with a readable list of problems; callers fail fast.
 */
export function loadMainConfig(
  env: NodeJS.ProcessEnv = process.env,
): AppConfig {
  const source: Record<string, string | undefined> = {};
  for (const key of Object.keys(envObjectSchema.shape)) {
    if (env[key] !== undefined) {
      source[key] = env[key];
    }
  }
  const parsed = envSchema.safeParse(source);
  if (!parsed.success) {
    const problems = parsed.error.issues
      .map((issue) => `${issue.path.join('.') || '(root)'}: ${issue.message}`)
      .join('; ');
    throw new ConfigError(`Invalid configuration: ${problems}`);
  }
  const v = parsed.data;
  return {
    nodeEnv: v.NODE_ENV,
    port: v.PORT,
    storageFile: v.STORAGE_FILE,
    authEnabled: v.AUTH_ENABLED,
    idempotencyRequired: v.IDEMPOTENCY_REQUIRED,
    apiKey: v.API_KEY ?? '',
    jwtSecret: v.JWT_SECRET ?? '',
    jwtTtlSeconds: v.JWT_TTL_SECONDS,
    maxDeliveryAttempts:
      v.MAX_DELIVERY_ATTEMPTS === 0 ? null : v.MAX_DELIVERY_ATTEMPTS,
    deliveryBackoffBaseMs: v.DELIVERY_BACKOFF_BASE_MS,
    deliveryBackoffMaxMs: v.DELIVERY_BACKOFF_MAX_MS,
    deliveryAckTimeoutMs: v.DELIVERY_ACK_TIMEOUT_MS,
    deliveryPollIntervalMs: v.DELIVERY_POLL_INTERVAL_MS,
    deliveryWorkerEnabled: v.DELIVERY_WORKER_ENABLED,
    guestMode: v.GUEST_MODE,
    logLevel: v.LOG_LEVEL,
    rateLimitEnabled: v.RATE_LIMIT_ENABLED,
    rateLimitLimit: v.RATE_LIMIT_LIMIT,
    rateLimitTtlMs: v.RATE_LIMIT_TTL_MS,
    storageFailpoint: v.STORAGE_FAILPOINT,
  };
}
