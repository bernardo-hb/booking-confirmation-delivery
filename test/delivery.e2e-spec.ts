import { randomUUID } from 'node:crypto';
import {
  createBooking,
  expectErrorEnvelope,
  http,
  parseLogs,
  readState,
  readStoredBytes,
  singleDeliveryId,
  sleep,
  startHarness,
  waitFor,
  type Harness,
} from './helpers/test-app';

interface StoredDelivery {
  id: string;
  state: string;
  attempts: number;
  maxAttempts: number | null;
  ackedAt: string | null;
  deadAt: string | null;
}

async function waitForDelivery(
  h: Harness,
  deliveryId: string,
  label: string,
  predicate: (
    delivery: StoredDelivery,
    state: Awaited<ReturnType<typeof readState>>,
  ) => boolean,
): Promise<{
  delivery: StoredDelivery;
  state: Awaited<ReturnType<typeof readState>>;
}> {
  return waitFor(label, async () => {
    const state = await readState(h);
    const delivery = state.deliveries[deliveryId] as unknown as
      StoredDelivery | undefined;
    if (delivery && predicate(delivery, state)) {
      return { delivery, state };
    }
    return undefined;
  });
}

function attemptLogs(
  h: Harness,
  deliveryId: string,
): Array<Record<string, unknown>> {
  return parseLogs(h.logs).filter(
    (line) =>
      line.event === 'delivery.attempt.finished' &&
      line.deliveryId === deliveryId,
  );
}

describe('Delivery (e2e)', () => {
  it('[AC-10] auto mode delivers exact payload, stores one message, ACKs and never re-delivers', async () => {
    const h = await startHarness({
      env: {
        DELIVERY_POLL_INTERVAL_MS: '5',
        DELIVERY_ACK_TIMEOUT_MS: '60',
      },
    });
    try {
      const created = await createBooking(
        h,
        { reservationId: 'res-ac10', guest: 'guest-ac10@example.com' },
        'idem-ac10',
      );
      const deliveryId = await singleDeliveryId(h);

      const { state, delivery } = await waitForDelivery(
        h,
        deliveryId,
        'delivery ACKED',
        (d) => d.state === 'ACKED',
      );
      await waitFor('attempt and inbox logs', () => {
        const lines = attemptLogs(h, deliveryId);
        const stored = parseLogs(h.logs).find(
          (line) =>
            line.event === 'guest.message.stored' &&
            line.deliveryId === deliveryId,
        );
        return lines.length === 1 && stored ? true : undefined;
      });
      expect(delivery).toEqual(
        expect.objectContaining({
          id: deliveryId,
          state: 'ACKED',
          attempts: 1,
          ackedAt: expect.any(String),
          deadAt: null,
        }),
      );

      const inboxEntries = Object.values(state.guestInbox);
      expect(inboxEntries).toHaveLength(1);
      expect(Object.keys(state.guestInbox)).toEqual([deliveryId]);
      expect(inboxEntries[0]).toEqual({
        deliveryId,
        confirmationCode: created.code,
        reservationId: 'res-ac10',
        receivedAt: expect.any(String),
        receiptCount: 1,
      });
      expect(Object.keys(inboxEntries[0]).sort()).toEqual([
        'confirmationCode',
        'deliveryId',
        'receiptCount',
        'receivedAt',
        'reservationId',
      ]);
      expect(JSON.stringify(state.guestInbox)).not.toContain(
        'guest-ac10@example.com',
      );

      const messages = await h.channel.listMessages();
      expect(messages).toEqual(inboxEntries);
      expect(await h.channel.getMessage(deliveryId)).toEqual(inboxEntries[0]);

      const workerLines = attemptLogs(h, deliveryId);
      expect(workerLines).toHaveLength(1);
      expect(workerLines[0]).toEqual(
        expect.objectContaining({
          deliveryId,
          attempt: 1,
          outcome: 'received',
          state: 'ACKED',
        }),
      );
      expect(workerLines[0].requestId).toMatch(/^wrk_/);
      const storedLine = parseLogs(h.logs).find(
        (line) =>
          line.event === 'guest.message.stored' &&
          line.deliveryId === deliveryId,
      );
      expect(storedLine).toEqual(
        expect.objectContaining({
          duplicate: false,
          receiptCount: 1,
        }),
      );

      // Wait past the ACK timeout and several poll cycles: ACKED is terminal.
      await sleep(150);
      const finalState = await readState(h);
      const finalDelivery = finalState.deliveries[
        deliveryId
      ] as unknown as StoredDelivery;
      expect(finalDelivery.state).toBe('ACKED');
      expect(finalDelivery.attempts).toBe(1);
      expect(finalState.guestInbox[deliveryId].receiptCount).toBe(1);
      expect(await h.channel.listMessages()).toHaveLength(1);
    } finally {
      await h.cleanup();
    }
  });

  it('[AC-11] failNext(N) then accept results in exactly one delivery', async () => {
    const h = await startHarness({
      env: {
        DELIVERY_POLL_INTERVAL_MS: '5',
        DELIVERY_ACK_TIMEOUT_MS: '500',
        DELIVERY_BACKOFF_BASE_MS: '5',
        DELIVERY_BACKOFF_MAX_MS: '20',
        MAX_DELIVERY_ATTEMPTS: '8',
      },
      policy: (channel) => channel.failNext(3),
    });
    try {
      await createBooking(
        h,
        { reservationId: 'res-ac11-fail', guest: 'guest-ac11@example.com' },
        'idem-ac11-fail',
      );
      const deliveryId = await singleDeliveryId(h);

      const { state, delivery } = await waitForDelivery(
        h,
        deliveryId,
        'delivery ACKED after failures',
        (d) => d.state === 'ACKED',
      );
      await waitFor('four attempt logs', () =>
        attemptLogs(h, deliveryId).length === 4 ? true : undefined,
      );
      expect(delivery.attempts).toBe(4);
      expect(delivery.ackedAt).toEqual(expect.any(String));

      const inbox = Object.values(state.guestInbox);
      expect(inbox).toHaveLength(1);
      expect(state.guestInbox[deliveryId].receiptCount).toBe(1);
      expect(inbox[0].confirmationCode).toMatch(/^[a-z0-9]{5}$/);
      expect(state.guestInbox[deliveryId].reservationId).toBe('res-ac11-fail');

      const outcomes = attemptLogs(h, deliveryId).map((line) => line.outcome);
      expect(outcomes).toEqual(['failed', 'failed', 'failed', 'received']);
      expect(await h.channel.listMessages()).toHaveLength(1);

      await sleep(60);
      const later = (await readState(h)).deliveries[
        deliveryId
      ] as unknown as StoredDelivery;
      expect(later.attempts).toBe(4);
      expect(later.state).toBe('ACKED');
    } finally {
      await h.cleanup();
    }
  });

  it('[AC-11] offlineFor(window) fails during the window then delivers', async () => {
    const h = await startHarness({
      env: {
        DELIVERY_POLL_INTERVAL_MS: '5',
        DELIVERY_ACK_TIMEOUT_MS: '500',
        DELIVERY_BACKOFF_BASE_MS: '5',
        DELIVERY_BACKOFF_MAX_MS: '10',
        MAX_DELIVERY_ATTEMPTS: '100',
      },
    });
    try {
      // Arm the offline window right before the booking. It is deliberately
      // long enough that test scheduling delays cannot expire it before the
      // first attempt; retries are at least 10ms apart, so at most ~50 of the
      // 100 attempts can be consumed before the window closes.
      h.channel.offlineFor(500);
      await createBooking(
        h,
        { reservationId: 'res-ac11-offline', guest: 'guest-ac11@example.com' },
        'idem-ac11-offline',
      );
      const deliveryId = await singleDeliveryId(h);

      const { state, delivery } = await waitForDelivery(
        h,
        deliveryId,
        'delivery ACKED after offline window',
        (d) => d.state === 'ACKED',
      );
      const outcomes = await waitFor('offline attempt logs', () => {
        const values = attemptLogs(h, deliveryId).map(
          (line) => line.outcome as string,
        );
        return values.length >= 2 && values[values.length - 1] === 'received'
          ? values
          : undefined;
      });
      expect(delivery.attempts).toBeGreaterThanOrEqual(2);
      expect(
        outcomes.filter((outcome) => outcome === 'failed').length,
      ).toBeGreaterThanOrEqual(1);
      expect(outcomes[outcomes.length - 1]).toBe('received');

      expect(Object.keys(state.guestInbox)).toEqual([deliveryId]);
      expect(state.guestInbox[deliveryId].receiptCount).toBe(1);
      expect(Object.values(state.guestInbox)).toHaveLength(1);
      expect(h.channel.getPolicyState().offline).toBe(false);
    } finally {
      await h.cleanup();
    }
  });

  it('[AC-11] default retries are unlimited past 8 failures and survive restart', async () => {
    const hA = await startHarness({
      env: {
        DELIVERY_POLL_INTERVAL_MS: '5',
        DELIVERY_ACK_TIMEOUT_MS: '500',
        DELIVERY_BACKOFF_BASE_MS: '5',
        DELIVERY_BACKOFF_MAX_MS: '20',
      },
      policy: (channel) => channel.failNext(1000),
    });
    let hB: Harness | undefined;
    try {
      await createBooking(
        hA,
        {
          reservationId: 'res-ac11-unlimited',
          guest: 'guest-ac11-u@example.com',
        },
        'idem-ac11-unlimited',
      );
      const deliveryId = await singleDeliveryId(hA);

      const nineFailures = await waitForDelivery(
        hA,
        deliveryId,
        'at least 9 failed attempts while still retrying',
        (d) => d.attempts >= 9 && d.state === 'PENDING',
      );
      expect(nineFailures.delivery.maxAttempts).toBeNull();
      expect(nineFailures.state.guestInbox).toEqual({});
      await hA.close();

      // Restart on the same storage with a healthy guest: the persisted
      // delivery must continue past the old 8-attempt cap, not be DEAD.
      hB = await startHarness({
        dir: hA.dir,
        env: {
          DELIVERY_POLL_INTERVAL_MS: '5',
          DELIVERY_ACK_TIMEOUT_MS: '500',
          DELIVERY_BACKOFF_BASE_MS: '5',
          DELIVERY_BACKOFF_MAX_MS: '20',
        },
      });
      const { state, delivery } = await waitForDelivery(
        hB,
        deliveryId,
        'unlimited delivery ACKED after restart',
        (d, s) =>
          d.state === 'ACKED' && s.guestInbox[deliveryId]?.receiptCount === 1,
      );
      expect(delivery.attempts).toBeGreaterThanOrEqual(10);
      expect(delivery.maxAttempts).toBeNull();
      expect(delivery.deadAt).toBeNull();
      expect(Object.keys(state.guestInbox)).toEqual([deliveryId]);
      expect(state.guestInbox[deliveryId].reservationId).toBe(
        'res-ac11-unlimited',
      );
      expect(await hB.channel.listMessages()).toHaveLength(1);
    } finally {
      if (hB) {
        await hB.cleanup();
      }
      await hA.cleanup();
    }
  });

  it('[AC-12] duplicate deliveryId is stored once with receiptCount incremented', async () => {
    const h = await startHarness({
      env: {
        GUEST_MODE: 'manual',
        DELIVERY_WORKER_ENABLED: 'false',
      },
    });
    try {
      const created = await createBooking(
        h,
        { reservationId: 'res-ac12-dup', guest: 'guest-ac12@example.com' },
        'idem-ac12-dup',
      );
      const stateBefore = await readState(h);
      const deliveryId = Object.keys(stateBefore.deliveries)[0];
      const message = {
        confirmationCode: created.code,
        reservationId: 'res-ac12-dup',
        deliveryId,
      };

      expect(await h.channel.deliver(message)).toBe('received');
      const first = await readState(h);
      const firstEntry = first.guestInbox[deliveryId];
      expect(Object.keys(first.guestInbox)).toEqual([deliveryId]);
      expect(firstEntry.receiptCount).toBe(1);

      expect(await h.channel.deliver(message)).toBe('received');
      const second = await readState(h);
      const secondEntry = second.guestInbox[deliveryId];
      expect(Object.keys(second.guestInbox)).toEqual([deliveryId]);
      expect(secondEntry.receiptCount).toBe(2);
      expect(secondEntry.receivedAt).toBe(firstEntry.receivedAt);
      expect(secondEntry.confirmationCode).toBe(firstEntry.confirmationCode);
      expect(secondEntry.reservationId).toBe(firstEntry.reservationId);

      const messages = await h.channel.listMessages();
      expect(messages).toHaveLength(1);
      expect(messages[0]).toEqual(secondEntry);
      expect(await h.channel.getMessage(deliveryId)).toEqual(secondEntry);
    } finally {
      await h.cleanup();
    }
  });

  it('[AC-12] persisted inbox dedupes after restart between delivery and ACK commit', async () => {
    const hA = await startHarness({
      env: {
        DELIVERY_POLL_INTERVAL_MS: '5',
        DELIVERY_ACK_TIMEOUT_MS: '400',
        DELIVERY_BACKOFF_BASE_MS: '5',
        DELIVERY_BACKOFF_MAX_MS: '10',
      },
      policy: (channel) => channel.dropNextAcks(1),
    });
    let hB: Harness | undefined;
    try {
      const created = await createBooking(
        hA,
        {
          reservationId: 'res-ac12-restart',
          guest: 'guest-ac12restart@example.com',
        },
        'idem-ac12-restart',
      );
      const deliveryId = await singleDeliveryId(hA);

      // App A: message stored, ACK dropped, delivery remains SENT.
      await waitForDelivery(
        hA,
        deliveryId,
        'stored message without ACK',
        (d, state) =>
          d.state === 'SENT' &&
          d.attempts === 1 &&
          state.guestInbox[deliveryId]?.receiptCount === 1,
      );
      await hA.close();

      const afterClose = await readState(hA);
      const closedDelivery = afterClose.deliveries[
        deliveryId
      ] as unknown as StoredDelivery;
      expect(closedDelivery.state).toBe('SENT');
      expect(closedDelivery.attempts).toBe(1);
      expect(closedDelivery.ackedAt).toBeNull();
      expect(Object.keys(afterClose.guestInbox)).toEqual([deliveryId]);
      expect(afterClose.guestInbox[deliveryId].receiptCount).toBe(1);

      // App B on the same storage file with a clean auto-mode channel.
      hB = await startHarness({
        dir: hA.dir,
        env: {
          GUEST_MODE: 'auto',
          DELIVERY_POLL_INTERVAL_MS: '5',
          DELIVERY_ACK_TIMEOUT_MS: '400',
        },
      });
      const { state, delivery } = await waitForDelivery(
        hB,
        deliveryId,
        're-delivery ACKED after restart',
        (d, s) =>
          d.state === 'ACKED' && s.guestInbox[deliveryId]?.receiptCount === 2,
        4000,
      );
      expect(delivery.state).toBe('ACKED');
      expect(delivery.attempts).toBe(2);
      expect(delivery.ackedAt).toEqual(expect.any(String));
      expect(Object.keys(state.guestInbox)).toEqual([deliveryId]);
      expect(state.guestInbox[deliveryId]).toEqual({
        deliveryId,
        confirmationCode: created.code,
        reservationId: 'res-ac12-restart',
        receivedAt: expect.any(String),
        receiptCount: 2,
      });
      expect(Object.keys(state.bookings)).toHaveLength(1);
      expect(Object.keys(state.deliveries)).toHaveLength(1);

      const messages = await hB.channel.listMessages();
      expect(messages).toHaveLength(1);
      expect(messages[0].receiptCount).toBe(2);
    } finally {
      if (hB) {
        await hB.cleanup();
      }
      await hA.cleanup();
    }
  });

  it('[AC-13] dropped ACK leads to re-delivery, dedupe and ACKED', async () => {
    const h = await startHarness({
      env: {
        DELIVERY_POLL_INTERVAL_MS: '5',
        DELIVERY_ACK_TIMEOUT_MS: '40',
        DELIVERY_BACKOFF_BASE_MS: '5',
        DELIVERY_BACKOFF_MAX_MS: '10',
      },
      policy: (channel) => channel.dropNextAcks(1),
    });
    try {
      await createBooking(
        h,
        { reservationId: 'res-ac13', guest: 'guest-ac13@example.com' },
        'idem-ac13',
      );
      const deliveryId = await singleDeliveryId(h);

      const { state, delivery } = await waitForDelivery(
        h,
        deliveryId,
        'delivery ACKED after dropped ACK',
        (d) => d.state === 'ACKED',
      );
      await waitFor('two finished attempts and two stored events', () => {
        const finishedLines = attemptLogs(h, deliveryId);
        const storedLines = parseLogs(h.logs).filter(
          (line) =>
            line.event === 'guest.message.stored' &&
            line.deliveryId === deliveryId,
        );
        return finishedLines.length === 2 && storedLines.length === 2
          ? true
          : undefined;
      });
      expect(delivery.attempts).toBe(2);
      expect(delivery.ackedAt).toEqual(expect.any(String));
      expect(Object.keys(state.guestInbox)).toEqual([deliveryId]);
      expect(state.guestInbox[deliveryId].receiptCount).toBe(2);
      expect(Object.values(state.guestInbox)).toHaveLength(1);

      const finished = attemptLogs(h, deliveryId);
      expect(finished).toHaveLength(2);
      expect(finished[0]).toEqual(
        expect.objectContaining({ outcome: 'received', state: 'SENT' }),
      );
      expect(finished[1]).toEqual(
        expect.objectContaining({ outcome: 'received', state: 'ACKED' }),
      );

      const storedLines = parseLogs(h.logs).filter(
        (line) =>
          line.event === 'guest.message.stored' &&
          line.deliveryId === deliveryId,
      );
      expect(storedLines).toHaveLength(2);
      expect(storedLines[0]).toEqual(
        expect.objectContaining({ duplicate: false, receiptCount: 1 }),
      );
      expect(storedLines[1]).toEqual(
        expect.objectContaining({ duplicate: true, receiptCount: 2 }),
      );

      await sleep(100);
      const laterState = await readState(h);
      const later = laterState.deliveries[
        deliveryId
      ] as unknown as StoredDelivery;
      expect(later.state).toBe('ACKED');
      expect(later.attempts).toBe(2);
      expect(laterState.guestInbox[deliveryId].receiptCount).toBe(2);
      expect(await h.channel.listMessages()).toHaveLength(1);
    } finally {
      await h.cleanup();
    }
  });

  it('[AC-14] double ACK is a no-op', async () => {
    const h = await startHarness({
      env: {
        GUEST_MODE: 'manual',
        DELIVERY_POLL_INTERVAL_MS: '5',
        DELIVERY_ACK_TIMEOUT_MS: '60000',
      },
    });
    try {
      await createBooking(
        h,
        { reservationId: 'res-ac14-double', guest: 'guest-ac14@example.com' },
        'idem-ac14-double',
      );
      const deliveryId = await singleDeliveryId(h);
      await waitForDelivery(
        h,
        deliveryId,
        'manual delivery SENT',
        (d, state) =>
          d.state === 'SENT' &&
          state.guestInbox[deliveryId]?.receiptCount === 1,
      );

      const first = await http(h)
        .post(`/deliveries/${deliveryId}/ack`)
        .expect(200);
      expect(first.body).toEqual({
        deliveryId,
        state: 'ACKED',
        attempts: 1,
        ackedAt: expect.any(String),
      });
      expect(first.headers['x-request-id']).toEqual(expect.any(String));
      const bytesAfterFirst = await readStoredBytes(h.storageFile);

      await sleep(20);
      const second = await http(h)
        .post(`/deliveries/${deliveryId}/ack`)
        .expect(200);
      expect(second.body).toEqual(first.body);
      expect(second.headers['x-request-id']).not.toBe(
        first.headers['x-request-id'],
      );
      expect(await readStoredBytes(h.storageFile)).toBe(bytesAfterFirst);

      await sleep(80);
      const state = await readState(h);
      const delivery = state.deliveries[
        deliveryId
      ] as unknown as StoredDelivery;
      expect(delivery.state).toBe('ACKED');
      expect(delivery.attempts).toBe(1);
      expect(delivery.ackedAt).toBe(first.body.ackedAt);
      expect(state.guestInbox[deliveryId].receiptCount).toBe(1);
    } finally {
      await h.cleanup();
    }
  });

  it('[AC-14] ACK unknown or malformed deliveryId', async () => {
    const h = await startHarness({
      env: { DELIVERY_WORKER_ENABLED: 'false' },
    });
    try {
      const bytesBefore = await readStoredBytes(h.storageFile);

      const unknown = await http(h).post(`/deliveries/${randomUUID()}/ack`);
      expectErrorEnvelope(unknown, 404, 'DELIVERY_NOT_FOUND');

      for (const bad of ['not-a-uuid', '12345', `${randomUUID()}x`]) {
        const malformed = await http(h).post(`/deliveries/${bad}/ack`);
        expectErrorEnvelope(malformed, 400, 'VALIDATION_ERROR');
        expect(Array.isArray(malformed.body.error.details)).toBe(true);
      }

      expect(await readStoredBytes(h.storageFile)).toBe(bytesBefore);
    } finally {
      await h.cleanup();
    }
  });

  it('[AC-14] ACK before SENT returns 409', async () => {
    const h = await startHarness({
      env: { DELIVERY_WORKER_ENABLED: 'false' },
    });
    try {
      await createBooking(
        h,
        { reservationId: 'res-ac14-pending', guest: 'guest-ac14@example.com' },
        'idem-ac14-pending',
      );
      const deliveryId = await singleDeliveryId(h);
      const bytesBefore = await readStoredBytes(h.storageFile);

      const res = await http(h).post(`/deliveries/${deliveryId}/ack`);
      expectErrorEnvelope(res, 409, 'DELIVERY_NOT_SENT');
      expect(await readStoredBytes(h.storageFile)).toBe(bytesBefore);

      const state = await readState(h);
      const delivery = state.deliveries[
        deliveryId
      ] as unknown as StoredDelivery;
      expect(delivery.state).toBe('PENDING');
      expect(delivery.attempts).toBe(0);
      expect(delivery.ackedAt).toBeNull();
    } finally {
      await h.cleanup();
    }
  });

  it('[AC-14] ACK on DEAD returns 409', async () => {
    const h = await startHarness({
      env: {
        MAX_DELIVERY_ATTEMPTS: '1',
        DELIVERY_POLL_INTERVAL_MS: '5',
        DELIVERY_ACK_TIMEOUT_MS: '50',
      },
      policy: (channel) => channel.failNext(100),
    });
    try {
      await createBooking(
        h,
        { reservationId: 'res-ac14-dead', guest: 'guest-ac14@example.com' },
        'idem-ac14-dead',
      );
      const deliveryId = await singleDeliveryId(h);
      await waitForDelivery(
        h,
        deliveryId,
        'delivery DEAD',
        (d) => d.state === 'DEAD',
      );
      const bytesBefore = await readStoredBytes(h.storageFile);

      const res = await http(h).post(`/deliveries/${deliveryId}/ack`);
      expectErrorEnvelope(res, 409, 'DELIVERY_DEAD');
      expect(await readStoredBytes(h.storageFile)).toBe(bytesBefore);

      const state = await readState(h);
      const delivery = state.deliveries[
        deliveryId
      ] as unknown as StoredDelivery;
      expect(delivery.state).toBe('DEAD');
      expect(delivery.ackedAt).toBeNull();
      expect(state.guestInbox).toEqual({});
    } finally {
      await h.cleanup();
    }
  });

  it('[AC-15] exhausting opt-in MAX_DELIVERY_ATTEMPTS moves to terminal DEAD and health dead count', async () => {
    const h = await startHarness({
      env: {
        MAX_DELIVERY_ATTEMPTS: '3',
        DELIVERY_POLL_INTERVAL_MS: '5',
        DELIVERY_ACK_TIMEOUT_MS: '50',
        DELIVERY_BACKOFF_BASE_MS: '5',
        DELIVERY_BACKOFF_MAX_MS: '10',
      },
      policy: (channel) => channel.failNext(100),
    });
    try {
      await createBooking(
        h,
        { reservationId: 'res-ac15', guest: 'guest-ac15@example.com' },
        'idem-ac15',
      );
      const deliveryId = await singleDeliveryId(h);

      const { state, delivery } = await waitForDelivery(
        h,
        deliveryId,
        'delivery DEAD',
        (d) => d.state === 'DEAD',
      );
      await waitFor('three attempt logs', () =>
        attemptLogs(h, deliveryId).length === 3 ? true : undefined,
      );
      expect(delivery.attempts).toBe(3);
      expect(delivery.maxAttempts).toBe(3);
      expect(delivery.deadAt).toEqual(expect.any(String));
      expect(delivery.ackedAt).toBeNull();
      expect(state.guestInbox).toEqual({});

      const health = await http(h).get('/health').expect(200);
      expect(health.body.deliveries).toEqual({ pending: 0, dead: 1 });

      expect(attemptLogs(h, deliveryId)).toHaveLength(3);
      expect(h.channel.getPolicyState().failNext).toBe(97);

      // Terminal: no more deliver calls over several poll intervals.
      await sleep(100);
      const laterState = await readState(h);
      const later = laterState.deliveries[
        deliveryId
      ] as unknown as StoredDelivery;
      expect(later.state).toBe('DEAD');
      expect(later.attempts).toBe(3);
      expect(laterState.guestInbox).toEqual({});
      expect(attemptLogs(h, deliveryId)).toHaveLength(3);
      expect(h.channel.getPolicyState().failNext).toBe(97);

      const ack = await http(h).post(`/deliveries/${deliveryId}/ack`);
      expectErrorEnvelope(ack, 409, 'DELIVERY_DEAD');
    } finally {
      await h.cleanup();
    }
  });

  it('[AC-16] pending delivery resumes after restart', async () => {
    const hA = await startHarness({
      env: { DELIVERY_WORKER_ENABLED: 'false', GUEST_MODE: 'auto' },
    });
    let hB: Harness | undefined;
    try {
      const created = await createBooking(
        hA,
        { reservationId: 'res-ac16', guest: 'guest-ac16@example.com' },
        'idem-ac16',
      );
      const deliveryId = await singleDeliveryId(hA);
      const stateBefore = await readState(hA);
      const before = stateBefore.deliveries[
        deliveryId
      ] as unknown as StoredDelivery;
      expect(before.state).toBe('PENDING');
      expect(before.attempts).toBe(0);
      await hA.close();

      expect(Object.keys((await readState(hA)).bookings)).toHaveLength(1);

      hB = await startHarness({
        dir: hA.dir,
        env: {
          DELIVERY_POLL_INTERVAL_MS: '5',
          DELIVERY_ACK_TIMEOUT_MS: '100',
          GUEST_MODE: 'auto',
        },
      });
      const { state, delivery } = await waitForDelivery(
        hB,
        deliveryId,
        'pending delivery ACKED after restart',
        (d, s) =>
          d.state === 'ACKED' && s.guestInbox[deliveryId]?.receiptCount === 1,
      );
      expect(delivery.attempts).toBe(1);
      expect(delivery.state).toBe('ACKED');
      expect(delivery.ackedAt).toEqual(expect.any(String));
      expect(Object.keys(state.bookings)).toHaveLength(1);
      expect(state.bookings[created.booking.id]).toEqual(created.booking);
      expect(Object.keys(state.deliveries)).toHaveLength(1);
      expect(Object.keys(state.guestInbox)).toEqual([deliveryId]);
      expect(state.guestInbox[deliveryId].receiptCount).toBe(1);
      expect(await hB.channel.listMessages()).toHaveLength(1);
    } finally {
      if (hB) {
        await hB.cleanup();
      }
      await hA.cleanup();
    }
  });

  it('[AC-23] manual mode stays SENT until HTTP ACK then becomes ACKED', async () => {
    const h = await startHarness({
      env: {
        GUEST_MODE: 'manual',
        DELIVERY_POLL_INTERVAL_MS: '5',
        DELIVERY_ACK_TIMEOUT_MS: '60000',
        DELIVERY_BACKOFF_BASE_MS: '5',
        DELIVERY_BACKOFF_MAX_MS: '20',
      },
    });
    try {
      const created = await createBooking(
        h,
        { reservationId: 'res-ac23', guest: 'guest-ac23@example.com' },
        'idem-ac23',
      );
      const deliveryId = await singleDeliveryId(h);

      await waitForDelivery(
        h,
        deliveryId,
        'manual delivery SENT with inbox entry',
        (d, state) =>
          d.state === 'SENT' &&
          state.guestInbox[deliveryId]?.receiptCount === 1,
      );
      await waitFor('guest.message.stored log', () =>
        parseLogs(h.logs).some(
          (line) =>
            line.event === 'guest.message.stored' &&
            line.deliveryId === deliveryId,
        )
          ? true
          : undefined,
      );

      const storedLine = parseLogs(h.logs).find(
        (line) =>
          line.event === 'guest.message.stored' &&
          line.deliveryId === deliveryId,
      );
      expect(storedLine).toEqual(
        expect.objectContaining({ duplicate: false, receiptCount: 1 }),
      );
      expect(storedLine?.requestId).toMatch(/^wrk_/);

      // Stay SENT across many poll cycles without an HTTP ACK.
      await sleep(100);
      const midState = await readState(h);
      const midDelivery = midState.deliveries[
        deliveryId
      ] as unknown as StoredDelivery;
      expect(midDelivery.state).toBe('SENT');
      expect(midDelivery.attempts).toBe(1);
      expect(midDelivery.ackedAt).toBeNull();
      expect(midState.guestInbox[deliveryId].receiptCount).toBe(1);
      expect(midState.guestInbox[deliveryId].confirmationCode).toBe(
        created.code,
      );
      expect(attemptLogs(h, deliveryId)).toHaveLength(1);

      const ackRes = await http(h)
        .post(`/deliveries/${deliveryId}/ack`)
        .expect(200);
      expect(ackRes.body).toEqual({
        deliveryId,
        state: 'ACKED',
        attempts: 1,
        ackedAt: expect.any(String),
      });
      expect(ackRes.headers['x-request-id']).toEqual(expect.any(String));

      await sleep(80);
      const finalState = await readState(h);
      const finalDelivery = finalState.deliveries[
        deliveryId
      ] as unknown as StoredDelivery;
      expect(finalDelivery.state).toBe('ACKED');
      expect(finalDelivery.attempts).toBe(1);
      expect(finalDelivery.ackedAt).toBe(ackRes.body.ackedAt);
      expect(finalState.guestInbox[deliveryId].receiptCount).toBe(1);
      expect(attemptLogs(h, deliveryId)).toHaveLength(1);
      expect(Object.keys(finalState.guestInbox)).toEqual([deliveryId]);

      const health = await http(h).get('/health').expect(200);
      expect(health.body.deliveries).toEqual({ pending: 0, dead: 0 });
    } finally {
      await h.cleanup();
    }
  });
});
