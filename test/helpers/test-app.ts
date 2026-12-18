import { expect } from '@jest/globals';
import { promises as fs } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type { NestExpressApplication } from '@nestjs/platform-express';
import request from 'supertest';
import { createMainApp } from '../../src/app.factory';
import type { LogWriter } from '../../src/common/common.tokens';
import {
  loadMainConfig,
  type AppConfig,
  type GuestMode,
} from '../../src/config/app-config';
import { InMemoryGuestChannel } from '../../src/guest-channel/in-memory-guest-channel';
import {
  createEmptyState,
  type AppState,
  type Booking,
} from '../../src/storage/state.schema';

export const TEST_API_KEY = 'bk_test_api_key_0123456789abcdef';
export const TEST_JWT_SECRET =
  'test_jwt_secret_0123456789abcdef0123456789abcdef';

export interface HarnessOptions {
  dir?: string;
  env?: Record<string, string | undefined>;
  skipInit?: boolean;
  rawState?: string;
  logWriter?: LogWriter;
  policy?: (channel: InMemoryGuestChannel) => void;
}

export interface Harness {
  app: NestExpressApplication;
  channel: InMemoryGuestChannel;
  config: AppConfig;
  dir: string;
  storageFile: string;
  logs: string[];
  close(): Promise<void>;
  cleanup(): Promise<void>;
}

async function fileExists(file: string): Promise<boolean> {
  try {
    await fs.access(file);
    return true;
  } catch {
    return false;
  }
}

export async function startHarness(
  options: HarnessOptions = {},
): Promise<Harness> {
  const dir =
    options.dir ?? (await fs.mkdtemp(path.join(os.tmpdir(), 'bcd-test-')));
  const storageFile = path.join(dir, 'state.json');

  const env: Record<string, string | undefined> = {
    NODE_ENV: 'test',
    // Existing auth/idempotency suites opt into the strict extras explicitly;
    // tests/defaults.e2e-spec.ts exercises the production defaults instead.
    AUTH_ENABLED: 'true',
    IDEMPOTENCY_REQUIRED: 'true',
    API_KEY: TEST_API_KEY,
    JWT_SECRET: TEST_JWT_SECRET,
    STORAGE_FILE: storageFile,
    GUEST_MODE: 'auto',
    LOG_LEVEL: 'info',
    // Rate limiting is disabled in all suites except rate-limit.e2e-spec.ts,
    // which enables it explicitly with explicit limits.
    RATE_LIMIT_ENABLED: 'false',
    DELIVERY_POLL_INTERVAL_MS: '10',
    DELIVERY_ACK_TIMEOUT_MS: '100',
    DELIVERY_BACKOFF_BASE_MS: '5',
    DELIVERY_BACKOFF_MAX_MS: '20',
    ...options.env,
  };
  for (const key of Object.keys(env)) {
    if (env[key] === undefined) {
      delete env[key];
    }
  }
  const config = loadMainConfig(env);

  if (options.rawState !== undefined) {
    await fs.writeFile(storageFile, options.rawState, 'utf8');
  } else if (!(await fileExists(storageFile)) && !options.skipInit) {
    await fs.writeFile(
      storageFile,
      `${JSON.stringify(createEmptyState(), null, 2)}\n`,
      'utf8',
    );
  }

  const logs: string[] = [];
  const writer: LogWriter = (line) => {
    logs.push(line);
    options.logWriter?.(line);
  };

  let channel: InMemoryGuestChannel | undefined;
  const app = await createMainApp(config, {
    logWriter: writer,
    guestChannelFactory: (uow, mode, logger) => {
      channel = new InMemoryGuestChannel(mode, uow, logger);
      options.policy?.(channel);
      return channel;
    },
  });
  await app.listen(0, '127.0.0.1');

  let closed = false;
  const close = async (): Promise<void> => {
    if (!closed) {
      closed = true;
      await app.close();
    }
  };
  const cleanup = async (): Promise<void> => {
    await close();
    await fs.rm(dir, { recursive: true, force: true });
  };

  return {
    app,
    channel: channel!,
    config,
    dir,
    storageFile,
    logs,
    close,
    cleanup,
  };
}

export async function readStoredState(storageFile: string): Promise<AppState> {
  const raw = await fs.readFile(storageFile, 'utf8');
  return JSON.parse(raw) as AppState;
}

export async function readState(harness: Harness): Promise<AppState> {
  return readStoredState(harness.storageFile);
}

export async function readStoredBytes(storageFile: string): Promise<string> {
  return fs.readFile(storageFile, 'utf8');
}

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export async function waitFor<T>(
  label: string,
  probe: () =>
    Promise<T | null | undefined | false> | T | null | undefined | false,
  timeoutMs = 6000,
  intervalMs = 10,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  let lastError: unknown;
  while (Date.now() < deadline) {
    try {
      const value = await probe();
      if (value) {
        return value;
      }
    } catch (error) {
      lastError = error;
    }
    await sleep(intervalMs);
  }
  const suffix = lastError instanceof Error ? `: ${lastError.message}` : '';
  throw new Error(`Timed out waiting for ${label}${suffix}`);
}

export function http(harness: Harness): ReturnType<typeof request> {
  return request(harness.app.getHttpServer());
}

export interface BookingPayload {
  reservationId: string;
  guest: string;
}

export function bookingRequest(
  harness: Harness,
  payload: unknown,
  idempotencyKey?: string,
  apiKey: string | null = TEST_API_KEY,
): request.Test {
  const req = http(harness)
    .post('/bookings')
    .set('Content-Type', 'application/json')
    .set(
      'Idempotency-Key',
      idempotencyKey ?? `idem-${Date.now()}-${Math.random()}`,
    );
  if (apiKey !== null) {
    req.set('X-API-Key', apiKey);
  }
  return req.send(payload as object);
}

export async function createBooking(
  harness: Harness,
  payload: BookingPayload,
  idempotencyKey: string,
): Promise<{ code: string; booking: Booking }> {
  const res = await bookingRequest(harness, payload, idempotencyKey).expect(
    201,
  );
  const bookingId = (res.body as { booking: { id: string } }).booking.id;
  // The confirmation code is deliberately absent from the POST response; it
  // is read from persisted state (the same place the out-of-band channel gets it).
  const state = await readState(harness);
  const booking = state.bookings[bookingId];
  if (!booking) {
    throw new Error(`Booking ${bookingId} was not persisted`);
  }
  return { code: booking.confirmationCode, booking };
}

export async function issueToken(harness: Harness): Promise<string> {
  const res = await http(harness)
    .post('/auth/token')
    .send({ apiKey: TEST_API_KEY })
    .expect(201);
  return res.body.accessToken as string;
}

export function getBookingByCode(
  harness: Harness,
  code: string,
  token: string | null,
): request.Test {
  const req = http(harness).get(`/${encodeURIComponent(code)}`);
  if (token !== null) {
    req.set('Authorization', `Bearer ${token}`);
  }
  return req;
}

export function parseLogs(logs: string[]): Array<Record<string, unknown>> {
  return logs.map((line) => JSON.parse(line) as Record<string, unknown>);
}

export async function singleDeliveryId(harness: Harness): Promise<string> {
  const state = await readState(harness);
  const ids = Object.keys(state.deliveries);
  if (ids.length !== 1) {
    throw new Error(`Expected exactly one delivery, found ${ids.length}`);
  }
  return ids[0];
}

export function expectErrorEnvelope(
  res: request.Response,
  status: number,
  code: string,
  options: { source?: boolean } = {},
): void {
  const source = options.source ?? true;
  expect(res.status).toBe(status);
  expect(res.headers['content-type']).toMatch(/application\/json/);
  expect(res.body).toEqual({
    error: expect.objectContaining({
      code,
      message: expect.any(String),
      requestId: expect.any(String),
    }),
  });
  const envelope = res.body.error as Record<string, unknown>;
  expect(res.headers['x-request-id']).toBe(envelope.requestId);
  expect(Object.keys(envelope)).not.toContain('stack');
  if (source) {
    expect(typeof envelope.file).toBe('string');
    expect(typeof envelope.line).toBe('number');
  } else {
    expect('file' in envelope).toBe(false);
    expect('line' in envelope).toBe(false);
  }
}

export function defaultEnv(
  overrides: Record<string, string | undefined> = {},
): Record<string, string | undefined> {
  return {
    NODE_ENV: 'test',
    AUTH_ENABLED: 'true',
    IDEMPOTENCY_REQUIRED: 'true',
    API_KEY: TEST_API_KEY,
    JWT_SECRET: TEST_JWT_SECRET,
    GUEST_MODE: 'auto' satisfies GuestMode,
    LOG_LEVEL: 'info',
    RATE_LIMIT_ENABLED: 'false',
    DELIVERY_POLL_INTERVAL_MS: '5',
    DELIVERY_ACK_TIMEOUT_MS: '1000',
    DELIVERY_BACKOFF_BASE_MS: '5',
    DELIVERY_BACKOFF_MAX_MS: '20',
    ...overrides,
  };
}
