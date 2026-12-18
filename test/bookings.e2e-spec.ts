import { promises as fs } from 'node:fs';
import {
  bookingRequest,
  expectErrorEnvelope,
  http,
  readState,
  readStoredBytes,
  startHarness,
  TEST_API_KEY,
  type Harness,
} from './helpers/test-app';

const CODE_PATTERN = /^[a-z0-9]{5}$/;

describe('Bookings (e2e)', () => {
  let h: Harness;

  beforeEach(async () => {
    h = await startHarness({ env: { DELIVERY_WORKER_ENABLED: 'false' } });
  });

  afterEach(async () => {
    await h.cleanup();
  });

  it('[AC-1] creates booking with code and pending delivery but returns no confirmation code or delivery payload', async () => {
    const res = await bookingRequest(
      h,
      { reservationId: 'res-ac1', guest: '  Guest@Example.COM  ' },
      'idem-ac1',
    ).expect(201);

    expect(Object.keys(res.body)).toEqual(['booking']);
    expect(res.body.booking).toEqual(
      expect.objectContaining({
        id: expect.stringMatching(/^bkg_[0-9a-f-]{36}$/),
        reservationId: 'res-ac1',
        guest: 'guest@example.com',
        createdAt: expect.any(String),
      }),
    );
    expect(Object.keys(res.body.booking).sort()).toEqual([
      'createdAt',
      'guest',
      'id',
      'reservationId',
    ]);
    expect(res.body.booking).not.toHaveProperty('confirmationCode');
    expect(res.body).not.toHaveProperty('confirmationCode');

    const state = await readState(h);
    const bookingId = res.body.booking.id as string;
    const storedBooking = state.bookings[bookingId];
    expect(storedBooking).toEqual(
      expect.objectContaining({
        id: bookingId,
        reservationId: 'res-ac1',
        guest: 'guest@example.com',
        confirmationCode: expect.stringMatching(CODE_PATTERN),
        createdAt: res.body.booking.createdAt,
      }),
    );
    const code = storedBooking.confirmationCode;
    expect(Object.keys(state.bookings)).toEqual([bookingId]);
    expect(state.codes).toEqual({ [code]: bookingId });
    expect(state.reservations).toEqual({ 'res-ac1': bookingId });

    const deliveries = Object.values(state.deliveries);
    expect(deliveries).toHaveLength(1);
    expect(deliveries[0]).toEqual(
      expect.objectContaining({
        bookingId,
        state: 'PENDING',
        attempts: 0,
        maxAttempts: null,
        attemptToken: null,
        ackedAt: null,
        deadAt: null,
      }),
    );
    expect(Object.keys(state.idempotency)).toHaveLength(1);
    expect(Object.values(state.idempotency)[0]).toEqual(
      expect.objectContaining({
        responseStatus: 201,
        responseBody: res.body,
        bookingId,
      }),
    );

    const serialized = JSON.stringify(res.body);
    expect(serialized).not.toContain(code);
    expect(serialized).not.toContain('confirmationCode');
    expect(serialized).not.toContain(deliveries[0].id);
    expect(serialized).not.toContain('deliveryId');
    expect(serialized).not.toContain('PENDING');
  });

  it('[AC-2] 50 parallel bookings with different keys produce 50 unique codes', async () => {
    const responses = await Promise.all(
      Array.from({ length: 50 }, (_, i) =>
        bookingRequest(
          h,
          { reservationId: `res-par-${i}`, guest: `guest${i}@example.com` },
          `idem-par-${i}`,
        ),
      ),
    );

    const state = await readState(h);
    for (const res of responses) {
      expect(res.status).toBe(201);
      expect(res.body).not.toHaveProperty('confirmationCode');
      expect(res.body.booking).not.toHaveProperty('confirmationCode');
      const stored = state.bookings[res.body.booking.id as string];
      expect(stored).toBeDefined();
      expect(stored.confirmationCode).toMatch(CODE_PATTERN);
    }
    const codes = Object.keys(state.codes);
    expect(codes).toHaveLength(50);
    expect(new Set(codes).size).toBe(50);

    expect(Object.keys(state.bookings)).toHaveLength(50);
    expect(Object.keys(state.reservations)).toHaveLength(50);
    expect(Object.keys(state.deliveries)).toHaveLength(50);
    expect(Object.keys(state.idempotency)).toHaveLength(50);
    for (const delivery of Object.values(state.deliveries)) {
      expect(delivery.state).toBe('PENDING');
      expect(delivery.maxAttempts).toBeNull();
    }
  });

  it('[AC-3] 20 parallel requests with the same key create one booking and identical responses', async () => {
    const body = { reservationId: 'res-same-key', guest: 'Same@Example.com' };
    const responses = await Promise.all(
      Array.from({ length: 20 }, () =>
        bookingRequest(h, body, 'idem-same-key'),
      ),
    );

    for (const res of responses) {
      expect(res.status).toBe(201);
      expect(res.body).toEqual(responses[0].body);
    }

    const state = await readState(h);
    expect(Object.keys(state.bookings)).toHaveLength(1);
    expect(Object.keys(state.codes)).toHaveLength(1);
    expect(Object.keys(state.reservations)).toHaveLength(1);
    expect(Object.keys(state.deliveries)).toHaveLength(1);
    expect(Object.keys(state.idempotency)).toHaveLength(1);
  });

  it('[AC-3] sequential replay returns the stored response', async () => {
    const first = await bookingRequest(
      h,
      { reservationId: 'res-replay', guest: 'guest@example.com' },
      'idem-replay',
    ).expect(201);
    expect(first.headers['idempotency-replayed']).toBeUndefined();

    const bytesBefore = await readStoredBytes(h.storageFile);
    const replay = await bookingRequest(
      h,
      { reservationId: ' res-replay ', guest: 'GUEST@EXAMPLE.COM' },
      'idem-replay',
    ).expect(201);

    expect(replay.body).toEqual(first.body);
    expect(replay.headers['idempotency-replayed']).toBe('true');
    expect(replay.headers['x-request-id']).not.toBe(
      first.headers['x-request-id'],
    );
    expect(await readStoredBytes(h.storageFile)).toBe(bytesBefore);

    const state = await readState(h);
    expect(Object.keys(state.bookings)).toHaveLength(1);
    expect(Object.keys(state.deliveries)).toHaveLength(1);
    expect(Object.keys(state.idempotency)).toHaveLength(1);
  });

  it('[AC-4] same key with different body returns 422 and persists nothing', async () => {
    const first = await bookingRequest(
      h,
      { reservationId: 'res-conflict-a', guest: 'a@example.com' },
      'idem-conflict',
    ).expect(201);
    const bytesBefore = await readStoredBytes(h.storageFile);

    const conflict = await bookingRequest(
      h,
      { reservationId: 'res-conflict-b', guest: 'a@example.com' },
      'idem-conflict',
    );
    expectErrorEnvelope(conflict, 422, 'IDEMPOTENCY_KEY_CONFLICT');
    expect(await readStoredBytes(h.storageFile)).toBe(bytesBefore);

    const emailConflict = await bookingRequest(
      h,
      { reservationId: 'res-conflict-a', guest: 'different@example.com' },
      'idem-conflict',
    );
    expectErrorEnvelope(emailConflict, 422, 'IDEMPOTENCY_KEY_CONFLICT');
    expect(await readStoredBytes(h.storageFile)).toBe(bytesBefore);

    const state = await readState(h);
    expect(Object.keys(state.bookings)).toHaveLength(1);
    expect(state.reservations['res-conflict-b']).toBeUndefined();

    const replay = await bookingRequest(
      h,
      { reservationId: 'res-conflict-a', guest: 'a@example.com' },
      'idem-conflict',
    ).expect(201);
    expect(replay.body).toEqual(first.body);
    expect(replay.headers['idempotency-replayed']).toBe('true');
  });

  it('[AC-5] rejects missing and malformed Idempotency-Key when required', async () => {
    const bytesBefore = await readStoredBytes(h.storageFile);
    const body = { reservationId: 'res-key-check', guest: 'guest@example.com' };

    const missing = await http(h)
      .post('/bookings')
      .set('X-API-Key', TEST_API_KEY)
      .send(body);
    expectErrorEnvelope(missing, 400, 'MISSING_IDEMPOTENCY_KEY');

    const empty = await http(h)
      .post('/bookings')
      .set('X-API-Key', TEST_API_KEY)
      .set('Idempotency-Key', '')
      .send(body);
    expectErrorEnvelope(empty, 400, 'MISSING_IDEMPOTENCY_KEY');

    const malformedKeys = [
      'has space',
      'bad$chars',
      'x'.repeat(129),
      'with/slash',
    ];
    for (const key of malformedKeys) {
      const res = await bookingRequest(h, body, key);
      expectErrorEnvelope(res, 400, 'INVALID_IDEMPOTENCY_KEY');
    }

    expect(await readStoredBytes(h.storageFile)).toBe(bytesBefore);
    const state = await readState(h);
    expect(state.bookings).toEqual({});
  });

  it('[AC-6] rejects invalid bodies, malformed JSON and oversized payloads', async () => {
    const bytesBefore = await readStoredBytes(h.storageFile);
    const invalidBodies: unknown[] = [
      { reservationId: 'res-no-guest' },
      { guest: 'no-reservation@example.com' },
      { reservationId: 'res-bad-email', guest: 'not-an-email' },
      { reservationId: 123, guest: 'guest@example.com' },
      { reservationId: 'res-extra', guest: 'guest@example.com', extra: true },
      { reservationId: 'has space', guest: 'guest@example.com' },
      { reservationId: '', guest: 'guest@example.com' },
      { reservationId: 'r'.repeat(65), guest: 'guest@example.com' },
      ['not', 'an', 'object'],
      { reservationId: ['res-array'], guest: 'guest@example.com' },
    ];

    for (let i = 0; i < invalidBodies.length; i += 1) {
      const res = await bookingRequest(
        h,
        invalidBodies[i],
        `idem-invalid-${i}`,
      );
      expectErrorEnvelope(res, 400, 'VALIDATION_ERROR');
      expect(Array.isArray(res.body.error.details)).toBe(true);
      expect(JSON.stringify(res.body.error.details)).not.toContain(
        'guest@example.com',
      );
    }

    const malformed = await http(h)
      .post('/bookings')
      .set('X-API-Key', TEST_API_KEY)
      .set('Idempotency-Key', 'idem-malformed-json')
      .set('Content-Type', 'application/json')
      .send('{"reservationId": "res-1"');
    expectErrorEnvelope(malformed, 400, 'INVALID_JSON');

    const oversized = await bookingRequest(
      h,
      {
        reservationId: 'res-oversized',
        guest: `${'a'.repeat(17000)}@example.com`,
      },
      'idem-oversized',
    );
    expectErrorEnvelope(oversized, 413, 'PAYLOAD_TOO_LARGE');

    expect(await readStoredBytes(h.storageFile)).toBe(bytesBefore);
    const state = await readState(h);
    expect(state.bookings).toEqual({});
    expect(state.deliveries).toEqual({});
    expect(state.idempotency).toEqual({});
  });

  it('[AC-25] reservationId is unique including under parallel different keys', async () => {
    const first = await bookingRequest(
      h,
      { reservationId: 'res-unique-seq', guest: 'first@example.com' },
      'idem-unique-seq-1',
    ).expect(201);
    const bytesAfterFirst = await readStoredBytes(h.storageFile);

    const sequentialConflict = await bookingRequest(
      h,
      { reservationId: 'res-unique-seq', guest: 'second@example.com' },
      'idem-unique-seq-2',
    );
    expectErrorEnvelope(sequentialConflict, 409, 'RESERVATION_ALREADY_BOOKED');
    expect(await readStoredBytes(h.storageFile)).toBe(bytesAfterFirst);

    // Same key + same body still replays; same key + different body is 422.
    const replay = await bookingRequest(
      h,
      { reservationId: 'res-unique-seq', guest: 'first@example.com' },
      'idem-unique-seq-1',
    ).expect(201);
    expect(replay.body).toEqual(first.body);

    const keyConflict = await bookingRequest(
      h,
      { reservationId: 'res-unique-seq', guest: 'third@example.com' },
      'idem-unique-seq-1',
    );
    expectErrorEnvelope(keyConflict, 422, 'IDEMPOTENCY_KEY_CONFLICT');

    const beforeParallel = await readState(h);
    expect(Object.keys(beforeParallel.bookings)).toHaveLength(1);

    const responses = await Promise.all(
      Array.from({ length: 20 }, (_, i) =>
        bookingRequest(
          h,
          { reservationId: 'res-unique-race', guest: `racer${i}@example.com` },
          `idem-unique-race-${i}`,
        ),
      ),
    );
    const statuses = responses.map((res) => res.status).sort((a, b) => a - b);
    expect(statuses.filter((status) => status === 201)).toHaveLength(1);
    expect(statuses.filter((status) => status === 409)).toHaveLength(19);
    for (const res of responses) {
      if (res.status === 409) {
        expect(res.body.error.code).toBe('RESERVATION_ALREADY_BOOKED');
        expect(res.headers['x-request-id']).toBe(res.body.error.requestId);
      }
    }

    const state = await readState(h);
    expect(Object.keys(state.bookings)).toHaveLength(2);
    expect(Object.keys(state.codes)).toHaveLength(2);
    expect(Object.keys(state.reservations)).toHaveLength(2);
    expect(Object.keys(state.deliveries)).toHaveLength(2);
    // Only the two successful bookings have idempotency records.
    expect(Object.keys(state.idempotency)).toHaveLength(2);
    expect(state.reservations['res-unique-race']).toBe(
      responses.find((res) => res.status === 201)!.body.booking.id,
    );

    const files = await fs.readdir(h.dir);
    expect(files.filter((name) => name.endsWith('.tmp'))).toEqual([]);
  });
});
