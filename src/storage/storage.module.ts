import { Global, Module } from '@nestjs/common';
import type { AppConfig } from '../config/app-config';
import { APP_CONFIG } from '../common/common.tokens';
import { JsonLogger } from '../common/logging/json-logger';
import { StorageAdapter } from './storage.adapter';
import { UnitOfWork } from './unit-of-work';

@Global()
@Module({
  providers: [
    {
      provide: StorageAdapter,
      inject: [APP_CONFIG, JsonLogger],
      useFactory: (config: AppConfig, logger: JsonLogger) =>
        new StorageAdapter(
          {
            storageFile: config.storageFile,
            storageFailpoint: config.storageFailpoint,
          },
          logger,
        ),
    },
    UnitOfWork,
  ],
  exports: [StorageAdapter, UnitOfWork],
})
export class StorageModule {}
