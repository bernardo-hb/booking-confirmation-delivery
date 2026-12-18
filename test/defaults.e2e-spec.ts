import {
  expectErrorEnvelope,
  http,
  readState,
  startHarness,
  waitFor,
  type Harness,
} from './helpers/test-app';

describe('Prompt compatibility defaults (e2e)', () => {
  let h: Harness;

  beforeEach(async () => {
    h = await startHarness({
      env: {
        AUTH_ENABLED: 'false',
        IDEMPOTENCY_REQUIRED: 'false',
        API_KEY: undefined,
        JWT_SECRET: undefined,
        DELIVERY_POLL_INTERVAL_MS: '5',
        DELIVERY_ACK_TIMEOUT_MS: '100',
      },
    });
  });

  afterEach(async () => {
    await h.cleanup();
  });

  it('[AC-26] default config accepts the prompt flow without credentials/idempotency, keeps the code out of POST, and returns flat GET details', async () => {
    const body = { reservationId: 'R123', guest: 'ana@example.com' };
    const post = await http(h).post('/bookings').send(body).expect(201);

    expect(post.body).toEqual({
      booking: {
        id: expect.stringMatching(/^bkg_[0-9a-f-]{36}$/),
        reservationId: 'R123',
        guest: 'ana@example.com',
        createdAt: expect.any(String),
      },
    });
    expect(post.body).not.toHaveProperty('confirmationCode');
    expect(post.body.booking).not.toHaveProperty('confirmationCode');

    const message = await waitFor('guest message in inbox', async () => {
      const state = await readState(h);
      return Object.values(state.guestInbox).find(
        (entry) => entry.reservationId === 'R123',
      );
    });
    expect(message.confirmationCode).toMatch(/^[a-z0-9]{5}$/);

    const state = await readState(h);
    expect(state.idempotency).toEqual({});
    expect(state.deliveries[message.deliveryId].maxAttempts).toBeNull();

    const get = await http(h).get(`/${message.confirmationCode}`).expect(200);
    expect(get.body).toEqual({
      id: post.body.booking.id,
      reservationId: 'R123',
      guest: 'ana@example.com',
      confirmationCode: message.confirmationCode,
      createdAt: post.body.booking.createdAt,
    });

    // Optional auth extra is explicitly disabled in the default config.
    const token = await http(h)
      .post('/auth/token')
      .send({ apiKey: 'anything' });
    expectErrorEnvelope(token, 404, 'AUTH_DISABLED');

    // Default rate limiting is off: more than 10 headerless bookings succeed.
    for (let i = 0; i < 10; i += 1) {
      const extra = await http(h)
        .post('/bookings')
        .send({
          reservationId: `R-bulk-${i}`,
          guest: `bulk${i}@example.com`,
        })
        .expect(201);
      expect(extra.body.booking).not.toHaveProperty('confirmationCode');
    }
    expect(Object.keys((await readState(h)).bookings)).toHaveLength(11);
  });
});
