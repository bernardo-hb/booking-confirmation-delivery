import { randomBytes } from 'node:crypto';
import { promises as fs } from 'node:fs';

const ENV_FILE = '.env';

async function exists(file: string): Promise<boolean> {
  try {
    await fs.access(file);
    return true;
  } catch {
    return false;
  }
}

async function main(): Promise<void> {
  const force = process.argv.includes('--force');
  if ((await exists(ENV_FILE)) && !force) {
    console.error(
      `${ENV_FILE} already exists. Re-run with --force to overwrite it.`,
    );
    process.exitCode = 1;
    return;
  }

  const apiKey = `bk_${randomBytes(24).toString('hex')}`;
  const jwtSecret = randomBytes(32).toString('hex');
  const lines = [
    'NODE_ENV=development',
    'PORT=3000',
    'STORAGE_FILE=./data/state.json',
    'AUTH_ENABLED=false',
    'IDEMPOTENCY_REQUIRED=false',
    `API_KEY=${apiKey}`,
    `JWT_SECRET=${jwtSecret}`,
    'JWT_TTL_SECONDS=900',
    'MAX_DELIVERY_ATTEMPTS=0',
    'DELIVERY_BACKOFF_BASE_MS=500',
    'DELIVERY_BACKOFF_MAX_MS=30000',
    'DELIVERY_ACK_TIMEOUT_MS=30000',
    'DELIVERY_POLL_INTERVAL_MS=500',
    'DELIVERY_WORKER_ENABLED=true',
    'GUEST_MODE=auto',
    'LOG_LEVEL=info',
    'RATE_LIMIT_ENABLED=false',
    'RATE_LIMIT_LIMIT=10',
    'RATE_LIMIT_TTL_MS=60000',
    '',
  ];

  try {
    await fs.writeFile(ENV_FILE, lines.join('\n'), {
      encoding: 'utf8',
      flag: force ? 'w' : 'wx',
      mode: 0o600,
    });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') {
      console.error(
        `${ENV_FILE} already exists. Re-run with --force to overwrite it.`,
      );
      process.exitCode = 1;
      return;
    }
    throw error;
  }

  console.log(
    `Wrote ${ENV_FILE} (mode 600) with optional API_KEY and JWT_SECRET values.`,
  );
  console.log('');
  console.log(`Optional demo API key: ${apiKey}`);
  console.log('JWT_SECRET is stored in .env (not printed).');
  console.log(
    `Auth is disabled by default (AUTH_ENABLED=false). Set AUTH_ENABLED=true in ${ENV_FILE} to enable the API key + JWT.`,
  );
  console.log('');
  console.log('Next steps:');
  console.log('  1. pnpm storage:init');
  console.log('  2. pnpm start:dev');
  console.log(
    '  3. Open http://localhost:3000/docs and call POST /bookings (no auth header needed by default).',
  );
}

main().catch((error: unknown) => {
  console.error(
    `Failed to seed credentials: ${error instanceof Error ? error.message : String(error)}`,
  );
  process.exitCode = 1;
});
