import { Injectable } from '@nestjs/common';
import { KeyedMutex } from '../common/mutex/keyed-mutex';
import { StorageAdapter } from './storage.adapter';
import type { AppState } from './state.schema';

const COMMIT_LOCK_KEY = 'uow:commit';

/**
 * Transactional boundary: read + clone, run work on the draft, atomically
 * persist, or discard the draft on any error. All mutations use run().
 */
@Injectable()
export class UnitOfWork {
  constructor(
    private readonly storage: StorageAdapter,
    private readonly mutex: KeyedMutex,
  ) {}

  async run<T>(work: (draft: AppState) => T | Promise<T>): Promise<T> {
    return this.mutex.runExclusive(COMMIT_LOCK_KEY, async () => {
      const base = await this.storage.read();
      const draft: AppState = structuredClone(base);
      const result = await work(draft);
      await this.storage.write(draft);
      return result;
    });
  }

  async read<T>(reader: (state: AppState) => T): Promise<T> {
    const state = await this.storage.read();
    return reader(state);
  }
}
