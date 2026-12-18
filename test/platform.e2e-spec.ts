import { getUnhandledErrors } from './setup';
import {
  bookingRequest,
  createBooking,
  expectErrorEnvelope,
  getBookingByCode,
  http,
  issueToken,
  parseLogs,
  readState,
  sleep,
  startHarness,
  TEST_API_KEY,
  TEST_JWT_SECRET,
  waitFor,
} from './helpers/test-app';

describe('Platform (e2e)', () => {
  it('[AC-19] error envelope includes source in non-production and omits it in production', async () => {
    const dev = await startHarness({
      env: { DELIVERY_WORKER_ENABLED: 'false', NODE_ENV: 'test' },
    });
    try {
      const missingHeader = await http(dev)
        .post('/bookings')
        .set('X-API-Key', TEST_API_KEY)
        .send({ reservationId: 'res-envelope-1', guest: 'guest@example.com' });
      expectErrorEnvelope(missingHeader, 400, 'MISSING_IDEMPOTENCY_KEY');
      const devError = missingHeader.body.error;
      expect(devError.file).toMatch(/bookings\.schemas\.ts$/);
      expect(devError.line).toBeGreaterThan(0);
      expect(Object.keys(devError)).not.toContain('stack');

      const missingAuth = await bookingRequest(
        dev,
        { reservationId: 'res-envelope-2', guest: 'guest@example.com' },
        'idem-envelope-2',
        null,
      );
      expectErrorEnvelope(missingAuth, 401, 'AUTH_MISSING');
      expect(missingAuth.body.error.file).toMatch(/auth\.guards\.ts$/);

      // Every error on the API uses the same envelope, including auth and 404s.
      const notFound = await http(dev).get('/definitely/not/a/route');
      expectErrorEnvelope(notFound, 404, 'ROUTE_NOT_FOUND');
    } finally {
      await dev.cleanup();
    }

    const prod = await startHarness({
      env: {
        DELIVERY_WORKER_ENABLED: 'false',
        NODE_ENV: 'production',
      },
    });
    try {
      const missingHeader = await http(prod)
        .post('/bookings')
        .set('X-API-Key', TEST_API_KEY)
        .send({ reservationId: 'res-envelope-3', guest: 'guest@example.com' });
      expectErrorEnvelope(missingHeader, 400, 'MISSING_IDEMPOTENCY_KEY', {
        source: false,
      });
      expect(missingHeader.body.error.requestId).toBe(
        missingHeader.headers['x-request-id'],
      );

      const invalidJson = await http(prod)
        .post('/bookings')
        .set('X-API-Key', TEST_API_KEY)
        .set('Idempotency-Key', 'idem-envelope-json')
        .set('Content-Type', 'application/json')
        .send('{"broken":');
      expectErrorEnvelope(invalidJson, 400, 'INVALID_JSON', { source: false });
    } finally {
      await prod.cleanup();
    }
  });

  it('[AC-20] logs are structured JSON with requestId, X-Request-Id is echoed or generated, and no secrets are logged', async () => {
    const h = await startHarness({
      env: { DELIVERY_WORKER_ENABLED: 'false' },
    });
    try {
      const echo = await http(h)
        .get('/health')
        .set('X-Request-Id', 'client-req-12345')
        .expect(200);
      expect(echo.headers['x-request-id']).toBe('client-req-12345');

      const unsafe = await http(h)
        .get('/health')
        .set('X-Request-Id', 'bad id!')
        .expect(200);
      const generatedId = unsafe.headers['x-request-id'];
      expect(generatedId).toMatch(/^req_[0-9a-f-]{36}$/);
      expect(generatedId).not.toBe('bad id!');

      const accessToken = await issueToken(h);
      const created = await createBooking(
        h,
        { reservationId: 'res-logs-1', guest: 'guest@example.com' },
        'idem-logs-1',
      );
      await getBookingByCode(h, created.code, accessToken).expect(200);

      const wrongKey = 'bk_wrong_log_secret_0123456789abcdef';
      const authError = await bookingRequest(
        h,
        { reservationId: 'res-logs-2', guest: 'guest@example.com' },
        'idem-logs-2',
        wrongKey,
      );
      expectErrorEnvelope(authError, 401, 'AUTH_INVALID_API_KEY');
      const errorRequestId = authError.headers['x-request-id'];

      await sleep(20);
      const lines = parseLogs(h.logs);
      expect(lines.length).toBeGreaterThan(0);
      for (const line of lines) {
        expect(typeof line.timestamp).toBe('string');
        expect(Number.isNaN(Date.parse(line.timestamp as string))).toBe(false);
        expect(['debug', 'info', 'warn', 'error']).toContain(line.level);
        expect(typeof line.message).toBe('string');
        expect(typeof line.requestId).toBe('string');
        expect((line.requestId as string).length).toBeGreaterThan(0);
      }

      const echoedLine = lines.find(
        (line) =>
          line.event === 'http.request.completed' &&
          line.requestId === 'client-req-12345',
      );
      expect(echoedLine).toEqual(
        expect.objectContaining({
          method: 'GET',
          route: '/health',
          statusCode: 200,
        }),
      );

      expect(
        lines.some(
          (line) =>
            line.event === 'http.request.completed' &&
            line.requestId === generatedId,
        ),
      ).toBe(true);

      const errorLine = lines.find(
        (line) =>
          line.event === 'http.error' && line.requestId === errorRequestId,
      );
      expect(errorLine).toEqual(
        expect.objectContaining({
          code: 'AUTH_INVALID_API_KEY',
          status: 401,
        }),
      );

      const requestLog = lines.find(
        (line) =>
          line.event === 'http.request.completed' &&
          line.route === '/bookings' &&
          line.statusCode === 201,
      );
      expect(requestLog).toBeDefined();

      const allLogs = h.logs.join('\n');
      expect(allLogs).not.toContain(TEST_API_KEY);
      expect(allLogs).not.toContain(TEST_JWT_SECRET);
      expect(allLogs).not.toContain(accessToken);
      expect(allLogs).not.toContain(wrongKey);
      expect(allLogs).not.toContain('guest@example.com');
      expect(allLogs).not.toContain('Authorization');
      expect(allLogs).not.toContain('X-API-Key');
    } finally {
      await h.cleanup();
    }
  });

  it('[AC-21] health reports storage readable and pending/dead counts', async () => {
    const pendingHarness = await startHarness({
      env: { DELIVERY_WORKER_ENABLED: 'false' },
    });
    try {
      await createBooking(
        pendingHarness,
        { reservationId: 'res-health-1', guest: 'one@example.com' },
        'idem-health-1',
      );
      await createBooking(
        pendingHarness,
        { reservationId: 'res-health-2', guest: 'two@example.com' },
        'idem-health-2',
      );
      const health = await http(pendingHarness).get('/health').expect(200);
      expect(health.body).toEqual({
        status: 'ok',
        uptimeSeconds: expect.any(Number),
        storage: { readable: true },
        deliveries: { pending: 2, dead: 0 },
      });
      expect(health.headers['x-request-id']).toEqual(expect.any(String));
    } finally {
      await pendingHarness.cleanup();
    }

    const deadHarness = await startHarness({
      env: {
        MAX_DELIVERY_ATTEMPTS: '1',
        DELIVERY_POLL_INTERVAL_MS: '5',
        DELIVERY_ACK_TIMEOUT_MS: '100',
      },
      policy: (channel) => channel.failNext(1),
    });
    try {
      await createBooking(
        deadHarness,
        { reservationId: 'res-health-3', guest: 'three@example.com' },
        'idem-health-3',
      );
      const deliveryId = await waitFor('delivery DEAD', async () => {
        const state = await readState(deadHarness);
        const delivery = Object.values(state.deliveries)[0];
        return delivery?.state === 'DEAD' ? delivery.id : undefined;
      });
      expect(deliveryId).toEqual(expect.any(String));
      const health = await http(deadHarness).get('/health').expect(200);
      expect(health.body).toEqual({
        status: 'ok',
        uptimeSeconds: expect.any(Number),
        storage: { readable: true },
        deliveries: { pending: 0, dead: 1 },
      });
    } finally {
      await deadHarness.cleanup();
    }
  });

  it('[AC-22] Swagger UI and OpenAPI document cover all endpoints, auth schemes and errors', async () => {
    const h = await startHarness({
      env: { DELIVERY_WORKER_ENABLED: 'false' },
    });
    try {
      const docs = await http(h).get('/docs').redirects(1).expect(200);
      expect(docs.headers['content-type']).toMatch(/text\/html/);
      expect(docs.text.toLowerCase()).toContain('swagger');

      const res = await http(h).get('/docs-json').expect(200);
      const doc = res.body as {
        openapi: string;
        paths: Record<
          string,
          Record<
            string,
            {
              responses: Record<string, unknown>;
              security?: Array<Record<string, unknown>>;
            }
          >
        >;
        components: {
          securitySchemes: Record<
            string,
            { type: string; in?: string; name?: string; scheme?: string }
          >;
        };
      };
      expect(doc.openapi).toMatch(/^3\./);

      expect(Object.keys(doc.paths).sort()).toEqual([
        '/auth/token',
        '/bookings',
        '/deliveries/{deliveryId}/ack',
        '/health',
        '/{code}',
      ]);

      expect(doc.components.securitySchemes.apiKey).toEqual(
        expect.objectContaining({
          type: 'apiKey',
          in: 'header',
          name: 'X-API-Key',
        }),
      );
      expect(doc.components.securitySchemes.bearer).toEqual(
        expect.objectContaining({
          type: 'http',
          scheme: 'bearer',
        }),
      );

      const createBooking = doc.paths['/bookings'].post;
      expect(createBooking.security).toContainEqual({ apiKey: [] });
      for (const status of [
        '201',
        '400',
        '401',
        '409',
        '413',
        '422',
        '429',
        '500',
        '503',
      ]) {
        expect(createBooking.responses[status]).toBeDefined();
      }

      const tokenOp = doc.paths['/auth/token'].post;
      for (const status of ['201', '400', '401']) {
        expect(tokenOp.responses[status]).toBeDefined();
      }

      const getCode = doc.paths['/{code}'].get;
      expect(getCode.security).toContainEqual({ bearer: [] });
      for (const status of ['200', '400', '401', '404', '503']) {
        expect(getCode.responses[status]).toBeDefined();
      }

      const ackOp = doc.paths['/deliveries/{deliveryId}/ack'].post;
      for (const status of ['200', '400', '404', '409']) {
        expect(ackOp.responses[status]).toBeDefined();
      }

      const healthOp = doc.paths['/health'].get;
      for (const status of ['200', '503']) {
        expect(healthOp.responses[status]).toBeDefined();
      }
    } finally {
      await h.cleanup();
    }
  });

  it('[AC-24] unknown route returns ROUTE_NOT_FOUND envelope', async () => {
    const h = await startHarness({
      env: { DELIVERY_WORKER_ENABLED: 'false' },
    });
    try {
      const getUnknown = await http(h).get('/definitely/not/a/route');
      expectErrorEnvelope(getUnknown, 404, 'ROUTE_NOT_FOUND');
      expect(typeof getUnknown.body.error.file).toBe('string');

      const postUnknown = await http(h).post('/not-a-route').send({});
      expectErrorEnvelope(postUnknown, 404, 'ROUTE_NOT_FOUND');
    } finally {
      await h.cleanup();
    }
  });

  it('[AC-24] invalid traffic does not produce unhandled rejections', async () => {
    const h = await startHarness({
      env: { DELIVERY_WORKER_ENABLED: 'false' },
    });
    try {
      await http(h)
        .post('/bookings')
        .set('X-API-Key', TEST_API_KEY)
        .set('Idempotency-Key', 'idem-unhandled')
        .set('Content-Type', 'application/json')
        .send('{"broken":')
        .expect(400);
      await http(h).post('/deliveries/not-a-uuid/ack').expect(400);
      await http(h).get('/definitely/not/a/route').expect(404);
      await http(h).get('/health').expect(200);
      await sleep(50);
      expect(getUnhandledErrors()).toEqual([]);
    } finally {
      await h.cleanup();
    }
  });
});
