import { randomUUID } from 'node:crypto';
import { promises as fs } from 'node:fs';
import * as path from 'node:path';
import type { OnModuleInit } from '@nestjs/common';
import type { AppConfig, StorageFailpoint } from '../config/app-config';
import { AppError } from '../common/errors/app-error';
import type { JsonLogger } from '../common/logging/json-logger';
import {
  appStateSchema,
  assertStateInvariants,
  type AppState,
} from './state.schema';

type StorageConfig = Pick<AppConfig, 'storageFile' | 'storageFailpoint'>;

/**
 * Async JSON-file storage adapter with atomic temp-file + rename writes.
 * It never creates or resets the file; missing/corrupt files are typed errors.
 */
export class StorageAdapter implements OnModuleInit {
  private failpoint: StorageFailpoint | undefined;

  constructor(
    private readonly config: StorageConfig,
    private readonly logger: JsonLogger,
  ) {
    this.failpoint = config.storageFailpoint;
  }

  async onModuleInit(): Promise<void> {
    await this.read();
  }

  async read(): Promise<AppState> {
    let raw: string;
    try {
      raw = await fs.readFile(this.config.storageFile, 'utf8');
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === 'ENOENT') {
        throw new AppError(
          'STORAGE_NOT_INITIALIZED',
          `Storage file "${this.config.storageFile}" does not exist. Run "pnpm storage:init".`,
          undefined,
          { cause: error },
        );
      }
      throw new AppError(
        'STORAGE_READ_FAILED',
        'Storage file could not be read',
        undefined,
        {
          cause: error,
        },
      );
    }

    let json: unknown;
    try {
      json = JSON.parse(raw);
    } catch (error) {
      throw new AppError(
        'STORAGE_CORRUPT',
        'Storage file is not valid JSON',
        undefined,
        {
          cause: error,
        },
      );
    }

    const parsed = appStateSchema.safeParse(json);
    if (!parsed.success) {
      throw new AppError(
        'STORAGE_CORRUPT',
        'Storage file does not match the state schema',
        undefined,
        {
          cause: new Error(
            parsed.error.issues
              .map((i) => `${i.path.join('.')}: ${i.message}`)
              .join('; '),
          ),
        },
      );
    }

    try {
      assertStateInvariants(parsed.data);
    } catch (error) {
      throw new AppError(
        'STORAGE_CORRUPT',
        'Storage file failed integrity checks',
        undefined,
        {
          cause: error,
        },
      );
    }

    return parsed.data;
  }

  async write(state: AppState): Promise<void> {
    const parsed = appStateSchema.safeParse(state);
    if (!parsed.success) {
      throw new AppError(
        'INTERNAL_ERROR',
        'Draft state failed schema validation',
        undefined,
        {
          cause: new Error(
            parsed.error.issues
              .map((i) => `${i.path.join('.')}: ${i.message}`)
              .join('; '),
          ),
        },
      );
    }
    try {
      assertStateInvariants(parsed.data);
    } catch (error) {
      throw new AppError(
        'INTERNAL_ERROR',
        'Draft state failed integrity checks',
        undefined,
        {
          cause: error,
        },
      );
    }

    const filePath = this.config.storageFile;
    const directory = path.dirname(filePath);
    const tempPath = `${filePath}.${process.pid}.${randomUUID()}.tmp`;
    const data = `${JSON.stringify(parsed.data, null, 2)}\n`;

    let handle: Awaited<ReturnType<typeof fs.open>> | undefined;
    try {
      handle = await fs.open(tempPath, 'wx');
      await handle.writeFile(data, 'utf8');
      await handle.sync();
      await handle.close();
      handle = undefined;

      if (this.failpoint === 'beforeRenameOnce') {
        this.failpoint = undefined;
        throw new Error('Injected storage failpoint: beforeRenameOnce');
      }

      await fs.rename(tempPath, filePath);
      await this.fsyncDirectory(directory);
    } catch (error) {
      if (handle) {
        await handle.close().catch(() => undefined);
      }
      await fs.unlink(tempPath).catch(() => undefined);
      if (error instanceof AppError) {
        throw error;
      }
      throw new AppError(
        'STORAGE_WRITE_FAILED',
        'Failed to persist state',
        undefined,
        {
          cause: error,
        },
      );
    }
  }

  private async fsyncDirectory(directory: string): Promise<void> {
    try {
      const handle = await fs.open(directory, 'r');
      try {
        await handle.sync();
      } finally {
        await handle.close();
      }
    } catch (error) {
      // Best-effort durability after the rename commit point.
      this.logger.debug('storage.directory_fsync_skipped', {
        event: 'storage.directory_fsync_skipped',
        reason: error instanceof Error ? error.message : 'unknown',
      });
    }
  }
}
