import { JwtService } from '@nestjs/jwt';
import { JWT_AUDIENCE, JWT_ISSUER, JWT_SCOPE } from '../src/config/app-config';
import {
  bookingRequest,
  createBooking,
  expectErrorEnvelope,
  getBookingByCode,
  http,
  issueToken,
  readState,
  startHarness,
  TEST_API_KEY,
  TEST_JWT_SECRET,
  type Harness,
} from './helpers/test-app';

describe('Auth (e2e)', () => {
  let h: Harness;

  beforeEach(async () => {
    h = await startHarness({ env: { DELIVERY_WORKER_ENABLED: 'false' } });
  });

  afterEach(async () => {
    await h.cleanup();
  });

  it('[AC-7] enforces API key on POST /bookings', async () => {
    const body = { reservationId: 'res-auth-1', guest: 'guest@example.com' };

    const missing = await bookingRequest(h, body, 'idem-auth-1', null);
    expectErrorEnvelope(missing, 401, 'AUTH_MISSING');

    const wrong = await bookingRequest(
      h,
      body,
      'idem-auth-1',
      'bk_wrong_api_key_0123456789abcdef',
    );
    expectErrorEnvelope(wrong, 401, 'AUTH_INVALID_API_KEY');

    const state = await readState(h);
    expect(state.bookings).toEqual({});
    expect(state.deliveries).toEqual({});

    const valid = await bookingRequest(h, body, 'idem-auth-1');
    expect(valid.status).toBe(201);
  });

  it('[AC-7] token endpoint exchanges the API key and rejects bad keys', async () => {
    const ok = await http(h)
      .post('/auth/token')
      .send({ apiKey: TEST_API_KEY })
      .expect(201);
    expect(ok.body).toEqual({
      accessToken: expect.any(String),
      tokenType: 'Bearer',
      expiresIn: 900,
    });
    const parts = (ok.body.accessToken as string).split('.');
    expect(parts).toHaveLength(3);

    const wrong = await http(h)
      .post('/auth/token')
      .send({ apiKey: 'bk_wrong_api_key_0123456789abcdef' });
    expectErrorEnvelope(wrong, 401, 'AUTH_INVALID_API_KEY');

    const invalidBody = await http(h).post('/auth/token').send({});
    expectErrorEnvelope(invalidBody, 400, 'VALIDATION_ERROR');

    const extraField = await http(h)
      .post('/auth/token')
      .send({ apiKey: TEST_API_KEY, extra: true });
    expectErrorEnvelope(extraField, 400, 'VALIDATION_ERROR');
  });

  it('[AC-7] rejects a JWT presented as an API key', async () => {
    const token = await issueToken(h);
    const res = await bookingRequest(
      h,
      { reservationId: 'res-auth-2', guest: 'guest@example.com' },
      'idem-auth-2',
      token,
    );
    expectErrorEnvelope(res, 401, 'AUTH_INVALID_API_KEY');
    expect((await readState(h)).bookings).toEqual({});
  });

  it('[AC-8] GET /:code rejects missing, malformed, wrong-secret and expired JWTs', async () => {
    const created = await createBooking(
      h,
      { reservationId: 'res-auth-3', guest: 'guest@example.com' },
      'idem-auth-3',
    );
    const code = created.code;

    const missing = await getBookingByCode(h, code, null);
    expectErrorEnvelope(missing, 401, 'AUTH_MISSING');

    const basic = await http(h)
      .get(`/${code}`)
      .set('Authorization', 'Basic abc123');
    expectErrorEnvelope(basic, 401, 'AUTH_MISSING');

    const bearerEmpty = await http(h)
      .get(`/${code}`)
      .set('Authorization', 'Bearer ');
    expectErrorEnvelope(bearerEmpty, 401, 'AUTH_MISSING');

    const malformed = await getBookingByCode(h, code, 'not.a.jwt');
    expectErrorEnvelope(malformed, 401, 'AUTH_TOKEN_INVALID');

    const jwt = new JwtService();
    const basePayload = { sub: 'api-client', scope: JWT_SCOPE };
    const baseOptions = {
      algorithm: 'HS256' as const,
      issuer: JWT_ISSUER,
      audience: JWT_AUDIENCE,
      expiresIn: 900,
    };

    const wrongSecretToken = await jwt.signAsync(basePayload, {
      ...baseOptions,
      secret: 'wrong_secret_0123456789abcdef0123456789abcdef',
    });
    const wrongSecret = await getBookingByCode(h, code, wrongSecretToken);
    expectErrorEnvelope(wrongSecret, 401, 'AUTH_TOKEN_INVALID');

    const expiredToken = await jwt.signAsync(basePayload, {
      ...baseOptions,
      secret: TEST_JWT_SECRET,
      expiresIn: -10,
    });
    const expired = await getBookingByCode(h, code, expiredToken);
    expectErrorEnvelope(expired, 401, 'AUTH_TOKEN_EXPIRED');

    const wrongAudienceToken = await jwt.signAsync(basePayload, {
      ...baseOptions,
      secret: TEST_JWT_SECRET,
      audience: 'other-audience',
    });
    const wrongAudience = await getBookingByCode(h, code, wrongAudienceToken);
    expectErrorEnvelope(wrongAudience, 401, 'AUTH_TOKEN_INVALID');

    const wrongScopeToken = await jwt.signAsync(
      { sub: 'api-client', scope: 'bookings:write' },
      { ...baseOptions, secret: TEST_JWT_SECRET },
    );
    const wrongScope = await getBookingByCode(h, code, wrongScopeToken);
    expectErrorEnvelope(wrongScope, 401, 'AUTH_TOKEN_INVALID');
  });

  it('[AC-8] rejects API key credentials on GET /:code and accepts a valid JWT', async () => {
    const created = await createBooking(
      h,
      { reservationId: 'res-auth-4', guest: 'guest@example.com' },
      'idem-auth-4',
    );

    const apiKeyAsBearer = await getBookingByCode(
      h,
      created.code,
      TEST_API_KEY,
    );
    expectErrorEnvelope(apiKeyAsBearer, 401, 'AUTH_TOKEN_INVALID');

    const apiKeyHeaderOnly = await http(h)
      .get(`/${created.code}`)
      .set('X-API-Key', TEST_API_KEY);
    expectErrorEnvelope(apiKeyHeaderOnly, 401, 'AUTH_MISSING');

    const token = await issueToken(h);
    const valid = await getBookingByCode(h, created.code, token).expect(200);
    expect(valid.body).toEqual(created.booking);
  });
});
