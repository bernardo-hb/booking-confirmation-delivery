import {
  createBooking,
  expectErrorEnvelope,
  getBookingByCode,
  issueToken,
  readState,
  startHarness,
  type Harness,
} from './helpers/test-app';

describe('Confirmations (e2e)', () => {
  let h: Harness;
  let token: string;

  beforeEach(async () => {
    h = await startHarness({ env: { DELIVERY_WORKER_ENABLED: 'false' } });
    token = await issueToken(h);
  });

  afterEach(async () => {
    await h.cleanup();
  });

  it('[AC-9] returns booking details for a valid code', async () => {
    const created = await createBooking(
      h,
      { reservationId: 'res-code-1', guest: 'guest@example.com' },
      'idem-code-1',
    );

    const res = await getBookingByCode(h, created.code, token).expect(200);
    expect(res.body).toEqual(created.booking);
    expect(Object.keys(res.body).sort()).toEqual([
      'confirmationCode',
      'createdAt',
      'guest',
      'id',
      'reservationId',
    ]);
    expect(JSON.stringify(res.body)).not.toContain('delivery');

    const state = await readState(h);
    expect(state.codes[created.code]).toBe(created.booking.id);
  });

  it('[AC-9] returns 404 for an unknown well-formed code', async () => {
    await createBooking(
      h,
      { reservationId: 'res-code-2', guest: 'guest@example.com' },
      'idem-code-2',
    );
    let unknown = 'zzzzz';
    while ((await readState(h)).codes[unknown]) {
      unknown = `${unknown.slice(1)}a`;
    }
    const res = await getBookingByCode(h, unknown, token);
    expectErrorEnvelope(res, 404, 'BOOKING_NOT_FOUND');
  });

  it('[AC-9] rejects malformed codes', async () => {
    await createBooking(
      h,
      { reservationId: 'res-code-3', guest: 'guest@example.com' },
      'idem-code-3',
    );

    const malformedCodes = [
      'abcd',
      'abcdef',
      'ABCDE',
      'ab$de',
      'ab de',
      "' OR 1=1--",
      'a-b-c',
    ];
    for (const code of malformedCodes) {
      const res = await getBookingByCode(h, code, token);
      expectErrorEnvelope(res, 400, 'INVALID_CODE_FORMAT');
    }

    // Auth is enforced before code format validation.
    const unauthenticated = await getBookingByCode(h, 'ABCDE', null);
    expectErrorEnvelope(unauthenticated, 401, 'AUTH_MISSING');
  });
});
