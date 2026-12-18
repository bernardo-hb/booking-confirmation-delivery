import { spawn, type ChildProcess } from 'node:child_process';
import { promises as fs } from 'node:fs';
import { createServer } from 'node:net';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  createEmptyState,
  type PersistedState,
} from '../src/storage/state.schema';
import {
  parseLogs,
  sleep,
  TEST_API_KEY,
  TEST_JWT_SECRET,
  waitFor,
} from './helpers/test-app';

const REPO_ROOT = path.resolve(__dirname, '..');

function getFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      if (!address || typeof address === 'string') {
        server.close();
        reject(new Error('Could not allocate a TCP port'));
        return;
      }
      const { port } = address;
      server.close((error) => {
        if (error) {
          reject(error);
        } else {
          resolve(port);
        }
      });
    });
  });
}

interface ExitResult {
  code: number | null;
  signal: NodeJS.Signals | null;
}

function waitForExit(
  child: ChildProcess,
  timeoutMs: number,
): Promise<ExitResult> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error('Child process did not exit after SIGTERM'));
    }, timeoutMs);
    child.once('exit', (code, signal) => {
      clearTimeout(timer);
      resolve({ code, signal });
    });
  });
}

describe('Graceful shutdown (e2e)', () => {
  it('[AC-S2] SIGTERM drains the worker and exits 0 with valid storage', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'bcd-shutdown-'));
    const stateFile = path.join(dir, 'state.json');
    await fs.writeFile(
      stateFile,
      `${JSON.stringify(createEmptyState(), null, 2)}\n`,
      'utf8',
    );
    const port = await getFreePort();
    const stdoutLines: string[] = [];
    const stderrLines: string[] = [];

    let child: ChildProcess | undefined;
    try {
      const env: NodeJS.ProcessEnv = {
        ...process.env,
        NODE_ENV: 'test',
        PORT: String(port),
        STORAGE_FILE: stateFile,
        API_KEY: TEST_API_KEY,
        JWT_SECRET: TEST_JWT_SECRET,
        JWT_TTL_SECONDS: '900',
        GUEST_MODE: 'manual',
        DELIVERY_POLL_INTERVAL_MS: '5',
        DELIVERY_ACK_TIMEOUT_MS: '60000',
        DELIVERY_BACKOFF_BASE_MS: '5',
        DELIVERY_BACKOFF_MAX_MS: '20',
        RATE_LIMIT_ENABLED: 'false',
        LOG_LEVEL: 'info',
      };

      child = spawn(
        process.execPath,
        [
          '-r',
          'ts-node/register/transpile-only',
          path.join(REPO_ROOT, 'src', 'main.ts'),
        ],
        { cwd: REPO_ROOT, env, stdio: ['ignore', 'pipe', 'pipe'] },
      );
      child.stdout!.setEncoding('utf8');
      child.stderr!.setEncoding('utf8');
      let stdoutBuffer = '';
      child.stdout!.on('data', (chunk: string) => {
        stdoutBuffer += chunk;
        const lines = stdoutBuffer.split('\n');
        stdoutBuffer = lines.pop() ?? '';
        stdoutLines.push(...lines.filter((line) => line.trim().length > 0));
      });
      child.stderr!.on('data', (chunk: string) => {
        stderrLines.push(chunk);
      });

      await waitFor(
        'server health',
        async () => {
          if (child!.exitCode !== null) {
            throw new Error(
              `Server exited early with ${child!.exitCode}: ${stderrLines.join('')}`,
            );
          }
          try {
            const res = await fetch(`http://127.0.0.1:${port}/health`);
            return res.status === 200 ? true : undefined;
          } catch {
            return undefined;
          }
        },
        15000,
      );

      const createRes = await fetch(`http://127.0.0.1:${port}/bookings`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-API-Key': TEST_API_KEY,
          'Idempotency-Key': 'idem-shutdown-1',
        },
        body: JSON.stringify({
          reservationId: 'res-shutdown',
          guest: 'shutdown@example.com',
        }),
      });
      expect(createRes.status).toBe(201);
      const created = (await createRes.json()) as {
        booking: { id: string };
      };

      // Wait until the worker has stored the guest message; the delivery is
      // then SENT awaiting a manual ACK.
      await waitFor('delivery SENT with stored message', async () => {
        const state = JSON.parse(
          await fs.readFile(stateFile, 'utf8'),
        ) as PersistedState;
        const delivery = Object.values(state.deliveries)[0];
        return delivery?.state === 'SENT' &&
          state.guestInbox[delivery.id]?.receiptCount === 1
          ? true
          : undefined;
      });

      const exitPromise = waitForExit(child, 10000);
      expect(child.kill('SIGTERM')).toBe(true);
      const exit = await exitPromise;
      expect(exit).toEqual({ code: 0, signal: null });

      const logs = parseLogs(stdoutLines);
      const listening = logs.find((line) => line.event === 'server.listening');
      expect(listening).toEqual(
        expect.objectContaining({ port, guestMode: 'manual' }),
      );
      expect(
        logs.find((line) => line.event === 'server.shutdown.signal'),
      ).toEqual(expect.objectContaining({ signal: 'SIGTERM' }));
      expect(
        logs.find((line) => line.event === 'server.shutdown.complete'),
      ).toEqual(expect.objectContaining({ signal: 'SIGTERM' }));
      expect(
        logs.find((line) => line.event === 'delivery.worker.stopped'),
      ).toBeDefined();
      expect(stdoutBuffer).toBe('');

      const finalState = JSON.parse(
        await fs.readFile(stateFile, 'utf8'),
      ) as PersistedState;
      expect(finalState.schemaVersion).toBe(1);
      expect(Object.keys(finalState.bookings)).toEqual([created.booking.id]);
      expect(Object.keys(finalState.deliveries)).toHaveLength(1);
      const delivery = Object.values(finalState.deliveries)[0];
      expect(delivery.state).toBe('SENT');
      expect(delivery.attempts).toBe(1);
      expect(finalState.guestInbox[delivery.id]).toEqual(
        expect.objectContaining({
          deliveryId: delivery.id,
          reservationId: 'res-shutdown',
          receiptCount: 1,
        }),
      );
      const files = await fs.readdir(dir);
      expect(files.filter((name) => name.endsWith('.tmp'))).toEqual([]);
    } finally {
      if (child && child.exitCode === null) {
        child.kill('SIGKILL');
        await sleep(50);
      }
      await fs.rm(dir, { recursive: true, force: true });
    }
  }, 25000);
});
