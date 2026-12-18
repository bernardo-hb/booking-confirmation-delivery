import { AppError } from './common/errors/app-error';
import { JsonLogger, defaultLogWriter } from './common/logging/json-logger';
import { SYSTEM_REQUEST_ID } from './common/logging/request-context';
import {
  ConfigError,
  loadMainConfig,
  type AppConfig,
} from './config/app-config';
import { createMainApp } from './app.factory';

function loadDotEnvIfPresent(): void {
  try {
    process.loadEnvFile?.('.env');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      throw error;
    }
  }
}

function logStartupFailure(stage: string, error: unknown): void {
  defaultLogWriter(
    JSON.stringify({
      timestamp: new Date().toISOString(),
      level: 'error',
      message: 'startup.failed',
      requestId: SYSTEM_REQUEST_ID,
      event: 'startup.failed',
      stage,
      code:
        error instanceof AppError
          ? error.code
          : error instanceof ConfigError
            ? 'CONFIG_ERROR'
            : 'INTERNAL_ERROR',
      reason: error instanceof Error ? error.message : 'unknown error',
    }),
  );
}

async function bootstrap(): Promise<void> {
  loadDotEnvIfPresent();

  let config: AppConfig;
  try {
    config = loadMainConfig(process.env);
  } catch (error) {
    logStartupFailure('config', error);
    process.exitCode = 1;
    return;
  }

  let app: Awaited<ReturnType<typeof createMainApp>>;
  try {
    app = await createMainApp(config);
  } catch (error) {
    logStartupFailure('init', error);
    process.exitCode = 1;
    return;
  }

  const logger = app.get(JsonLogger);
  try {
    await app.listen(config.port);
  } catch (error) {
    await app.close().catch(() => undefined);
    logStartupFailure('listen', error);
    process.exitCode = 1;
    return;
  }

  // Close the app explicitly so an in-flight worker tick and its storage
  // writes drain before the process exits naturally with code 0. (Nest's
  // enableShutdownHooks re-raises the signal after closing, which reports a
  // signal-terminated exit rather than a clean exit.)
  let shuttingDown = false;
  const shutdown = (signal: NodeJS.Signals): void => {
    if (shuttingDown) {
      return;
    }
    shuttingDown = true;
    logger.info('server.shutdown.signal', {
      event: 'server.shutdown.signal',
      signal,
    });
    void app
      .close()
      .then(() => {
        logger.info('server.shutdown.complete', {
          event: 'server.shutdown.complete',
          signal,
        });
        process.exitCode = 0;
      })
      .catch((error: unknown) => {
        logger.error('server.shutdown.failed', {
          event: 'server.shutdown.failed',
          signal,
          reason: error instanceof Error ? error.message : 'unknown error',
        });
        process.exitCode = 1;
      });
  };
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));

  logger.info('server.listening', {
    event: 'server.listening',
    port: config.port,
    nodeEnv: config.nodeEnv,
    guestMode: config.guestMode,
  });
}

bootstrap().catch((error: unknown) => {
  logStartupFailure('bootstrap', error);
  process.exitCode = 1;
});
