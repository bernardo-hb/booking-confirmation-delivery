import {
  bookingRequest,
  expectErrorEnvelope,
  http,
  readState,
  startHarness,
  type Harness,
} from './helpers/test-app';

describe('Rate limiting (e2e)', () => {
  let h: Harness;

  beforeEach(async () => {
    h = await startHarness({
      env: {
        DELIVERY_WORKER_ENABLED: 'false',
        RATE_LIMIT_ENABLED: 'true',
        RATE_LIMIT_LIMIT: '10',
        RATE_LIMIT_TTL_MS: '60000',
      },
    });
  });

  afterEach(async () => {
    await h.cleanup();
  });

  it('[AC-S1] limits POST /bookings to 10 requests per minute per API key', async () => {
    for (let i = 0; i < 10; i += 1) {
      await bookingRequest(
        h,
        { reservationId: `res-rate-${i}`, guest: `rate${i}@example.com` },
        `idem-rate-${i}`,
      ).expect(201);
    }
    expect(Object.keys((await readState(h)).bookings)).toHaveLength(10);

    const eleventh = await bookingRequest(
      h,
      { reservationId: 'res-rate-11', guest: 'rate11@example.com' },
      'idem-rate-11',
    );
    expectErrorEnvelope(eleventh, 429, 'RATE_LIMITED');
    expect(eleventh.headers['retry-after']).toBeDefined();

    const twelfth = await bookingRequest(
      h,
      { reservationId: 'res-rate-12', guest: 'rate12@example.com' },
      'idem-rate-12',
    );
    expectErrorEnvelope(twelfth, 429, 'RATE_LIMITED');

    // No extra bookings were persisted by rejected requests.
    expect(Object.keys((await readState(h)).bookings)).toHaveLength(10);

    // Other endpoints are unaffected by the booking limiter.
    await http(h).get('/health').expect(200);

    // Auth runs before throttling: an invalid key is 401, not a throttled 429.
    const invalidKey = await bookingRequest(
      h,
      { reservationId: 'res-rate-bad', guest: 'bad@example.com' },
      'idem-rate-bad',
      'bk_wrong_rate_limit_key_0123456789',
    );
    expectErrorEnvelope(invalidKey, 401, 'AUTH_INVALID_API_KEY');
  });
});
