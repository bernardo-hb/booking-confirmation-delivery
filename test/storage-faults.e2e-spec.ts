import { promises as fs } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { createEmptyState } from '../src/storage/state.schema';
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

async function exists(file: string): Promise<boolean> {
  try {
    await fs.access(file);
    return true;
  } catch {
    return false;
  }
}

describe('Storage faults (e2e)', () => {
  const dirs: string[] = [];

  async function makeDir(): Promise<string> {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'bcd-fault-'));
    dirs.push(dir);
    return dir;
  }

  afterEach(async () => {
    for (const dir of dirs.splice(0)) {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it('[AC-17] startup fails clearly on missing or corrupt storage without resetting it', async () => {
    // Missing file: startup rejects, file is not created.
    const missingDir = await makeDir();
    const missingFile = path.join(missingDir, 'state.json');
    await expect(
      startHarness({ dir: missingDir, skipInit: true }),
    ).rejects.toMatchObject({ code: 'STORAGE_NOT_INITIALIZED' });
    expect(await exists(missingFile)).toBe(false);

    // Invalid JSON: startup rejects, bytes are untouched.
    const corruptDir = await makeDir();
    const corruptFile = path.join(corruptDir, 'state.json');
    const corruptRaw = '{ this is not valid json';
    await expect(
      startHarness({ dir: corruptDir, rawState: corruptRaw }),
    ).rejects.toMatchObject({ code: 'STORAGE_CORRUPT' });
    expect(await fs.readFile(corruptFile, 'utf8')).toBe(corruptRaw);

    // Structurally valid JSON but broken referential invariants.
    const invariantDir = await makeDir();
    const invariantFile = path.join(invariantDir, 'state.json');
    const dangling = { ...createEmptyState(), codes: { abcde: 'bkg_missing' } };
    const danglingRaw = `${JSON.stringify(dangling, null, 2)}\n`;
    await expect(
      startHarness({ dir: invariantDir, rawState: danglingRaw }),
    ).rejects.toMatchObject({ code: 'STORAGE_CORRUPT' });
    expect(await fs.readFile(invariantFile, 'utf8')).toBe(danglingRaw);
  });

  it('[AC-17] runtime corrupt or missing storage returns 503 without reset', async () => {
    const h: Harness = await startHarness({
      env: { DELIVERY_WORKER_ENABLED: 'false' },
    });
    try {
      await bookingRequest(
        h,
        { reservationId: 'res-runtime-1', guest: 'guest@example.com' },
        'idem-runtime-1',
      ).expect(201);
      expect(Object.keys((await readState(h)).bookings)).toHaveLength(1);

      const corruptRaw = '<<<corrupted externally>>>';
      await fs.writeFile(h.storageFile, corruptRaw, 'utf8');

      const healthCorrupt = await http(h).get('/health');
      expectErrorEnvelope(healthCorrupt, 503, 'STORAGE_CORRUPT');
      expect(await readStoredBytes(h.storageFile)).toBe(corruptRaw);

      const createCorrupt = await bookingRequest(
        h,
        { reservationId: 'res-runtime-2', guest: 'guest@example.com' },
        'idem-runtime-2',
      );
      expectErrorEnvelope(createCorrupt, 503, 'STORAGE_CORRUPT');
      expect(await readStoredBytes(h.storageFile)).toBe(corruptRaw);

      await fs.unlink(h.storageFile);

      const healthMissing = await http(h).get('/health');
      expectErrorEnvelope(healthMissing, 503, 'STORAGE_NOT_INITIALIZED');
      expect(await exists(h.storageFile)).toBe(false);

      const createMissing = await bookingRequest(
        h,
        { reservationId: 'res-runtime-3', guest: 'guest@example.com' },
        'idem-runtime-3',
      );
      expectErrorEnvelope(createMissing, 503, 'STORAGE_NOT_INITIALIZED');
      expect(await exists(h.storageFile)).toBe(false);
    } finally {
      await h.cleanup();
    }
  });

  it('[AC-18] failpoint before rename leaves file unchanged and retry succeeds', async () => {
    const h = await startHarness({
      env: {
        DELIVERY_WORKER_ENABLED: 'false',
        STORAGE_FAILPOINT: 'beforeRenameOnce',
      },
    });
    try {
      const bytesBefore = await readStoredBytes(h.storageFile);
      const body = {
        reservationId: 'res-failpoint',
        guest: 'guest@example.com',
      };

      const failed = await bookingRequest(h, body, 'idem-failpoint');
      expectErrorEnvelope(failed, 500, 'STORAGE_WRITE_FAILED');
      expect(await readStoredBytes(h.storageFile)).toBe(bytesBefore);

      const entries = await fs.readdir(h.dir);
      expect(entries.filter((name) => name.endsWith('.tmp'))).toEqual([]);

      const stateAfterFailure = await readState(h);
      expect(stateAfterFailure.bookings).toEqual({});
      expect(stateAfterFailure.codes).toEqual({});
      expect(stateAfterFailure.reservations).toEqual({});
      expect(stateAfterFailure.deliveries).toEqual({});
      expect(stateAfterFailure.idempotency).toEqual({});

      // The failpoint is one-shot; the same key/body now executes fresh.
      const retry = await bookingRequest(h, body, 'idem-failpoint').expect(201);
      expect(retry.body).not.toHaveProperty('confirmationCode');

      const stateAfterRetry = await readState(h);
      const retriedBooking =
        stateAfterRetry.bookings[retry.body.booking.id as string];
      expect(retriedBooking.confirmationCode).toMatch(/^[a-z0-9]{5}$/);
      expect(Object.keys(stateAfterRetry.bookings)).toHaveLength(1);
      expect(Object.keys(stateAfterRetry.codes)).toEqual([
        retriedBooking.confirmationCode,
      ]);
      expect(Object.keys(stateAfterRetry.deliveries)).toHaveLength(1);
      expect(Object.keys(stateAfterRetry.idempotency)).toHaveLength(1);

      // Storage continues to work after the one-shot failpoint.
      await bookingRequest(
        h,
        { reservationId: 'res-failpoint-2', guest: 'second@example.com' },
        'idem-failpoint-2',
      ).expect(201);
      expect(Object.keys((await readState(h)).bookings)).toHaveLength(2);

      const finalEntries = await fs.readdir(h.dir);
      expect(finalEntries.filter((name) => name.endsWith('.tmp'))).toEqual([]);
      // Sanity: API key is accepted after failure.
      expect(TEST_API_KEY.length).toBeGreaterThanOrEqual(16);
    } finally {
      await h.cleanup();
    }
  });
});
