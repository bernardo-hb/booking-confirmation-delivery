import { ConfigError, loadMainConfig } from './app-config';

const VALID_ENV: NodeJS.ProcessEnv = {
  API_KEY: 'test_api_key_0123456789abcdef',
  JWT_SECRET: 'test_jwt_secret_0123456789abcdef0123456789abcdef',
};

describe('loadMainConfig', () => {
  it('applies challenge-compatible defaults without credentials', () => {
    const config = loadMainConfig({});
    expect(config).toEqual({
      nodeEnv: 'development',
      port: 3000,
      storageFile: './data/state.json',
      authEnabled: false,
      idempotencyRequired: false,
      apiKey: '',
      jwtSecret: '',
      jwtTtlSeconds: 900,
      maxDeliveryAttempts: null,
      deliveryBackoffBaseMs: 500,
      deliveryBackoffMaxMs: 30000,
      deliveryAckTimeoutMs: 30000,
      deliveryPollIntervalMs: 500,
      deliveryWorkerEnabled: true,
      guestMode: 'auto',
      logLevel: 'info',
      rateLimitEnabled: false,
      rateLimitLimit: 10,
      rateLimitTtlMs: 60000,
      storageFailpoint: undefined,
    });
  });

  it('requires API_KEY and JWT_SECRET only when AUTH_ENABLED=true', () => {
    expect(() => loadMainConfig({ AUTH_ENABLED: 'true' })).toThrow(ConfigError);
    expect(() => loadMainConfig({ AUTH_ENABLED: 'true' })).toThrow(/API_KEY/);
    expect(() =>
      loadMainConfig({
        AUTH_ENABLED: 'true',
        API_KEY: VALID_ENV.API_KEY,
      }),
    ).toThrow(/JWT_SECRET/);
    expect(() =>
      loadMainConfig({
        ...VALID_ENV,
        AUTH_ENABLED: 'true',
        API_KEY: 'short',
      }),
    ).toThrow(/API_KEY/);
    expect(() =>
      loadMainConfig({
        ...VALID_ENV,
        AUTH_ENABLED: 'true',
        JWT_SECRET: 'short',
      }),
    ).toThrow(/JWT_SECRET/);

    const config = loadMainConfig({
      ...VALID_ENV,
      AUTH_ENABLED: 'true',
      IDEMPOTENCY_REQUIRED: 'true',
      RATE_LIMIT_ENABLED: 'true',
      MAX_DELIVERY_ATTEMPTS: '5',
    });
    expect(config).toEqual(
      expect.objectContaining({
        authEnabled: true,
        idempotencyRequired: true,
        rateLimitEnabled: true,
        apiKey: VALID_ENV.API_KEY,
        jwtSecret: VALID_ENV.JWT_SECRET,
        maxDeliveryAttempts: 5,
      }),
    );
  });

  it('treats MAX_DELIVERY_ATTEMPTS=0 as unlimited and rejects invalid ranges', () => {
    expect(
      loadMainConfig({ ...VALID_ENV, MAX_DELIVERY_ATTEMPTS: '0' })
        .maxDeliveryAttempts,
    ).toBeNull();
    expect(() =>
      loadMainConfig({ ...VALID_ENV, MAX_DELIVERY_ATTEMPTS: '-1' }),
    ).toThrow(/MAX_DELIVERY_ATTEMPTS/);
    expect(() =>
      loadMainConfig({ ...VALID_ENV, MAX_DELIVERY_ATTEMPTS: '1001' }),
    ).toThrow(/MAX_DELIVERY_ATTEMPTS/);
    expect(() =>
      loadMainConfig({
        ...VALID_ENV,
        DELIVERY_BACKOFF_BASE_MS: '1000',
        DELIVERY_BACKOFF_MAX_MS: '500',
      }),
    ).toThrow(/DELIVERY_BACKOFF_MAX_MS must be greater than or equal/);
    expect(() =>
      loadMainConfig({ ...VALID_ENV, RATE_LIMIT_LIMIT: '0' }),
    ).toThrow(/RATE_LIMIT_LIMIT/);
    expect(() =>
      loadMainConfig({ ...VALID_ENV, GUEST_MODE: 'sometimes' }),
    ).toThrow(/GUEST_MODE/);
  });

  it('allows STORAGE_FAILPOINT only when NODE_ENV=test', () => {
    expect(() =>
      loadMainConfig({ ...VALID_ENV, STORAGE_FAILPOINT: 'beforeRenameOnce' }),
    ).toThrow(/STORAGE_FAILPOINT is only allowed when NODE_ENV=test/);

    expect(
      loadMainConfig({
        ...VALID_ENV,
        NODE_ENV: 'test',
        STORAGE_FAILPOINT: 'beforeRenameOnce',
      }).storageFailpoint,
    ).toBe('beforeRenameOnce');
  });

  it('parses booleans, numbers, and overrides for timings and rate limiting', () => {
    const config = loadMainConfig({
      ...VALID_ENV,
      NODE_ENV: 'production',
      PORT: '8080',
      STORAGE_FILE: '/var/lib/app/state.json',
      DELIVERY_WORKER_ENABLED: 'false',
      GUEST_MODE: 'manual',
      RATE_LIMIT_ENABLED: 'true',
      RATE_LIMIT_LIMIT: '25',
      RATE_LIMIT_TTL_MS: '120000',
      LOG_LEVEL: 'error',
    });
    expect(config).toEqual(
      expect.objectContaining({
        nodeEnv: 'production',
        port: 8080,
        storageFile: '/var/lib/app/state.json',
        deliveryWorkerEnabled: false,
        guestMode: 'manual',
        logLevel: 'error',
        rateLimitEnabled: true,
        rateLimitLimit: 25,
        rateLimitTtlMs: 120000,
      }),
    );
  });
});
