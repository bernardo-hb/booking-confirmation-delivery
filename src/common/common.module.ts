import { Global, Module, type DynamicModule } from '@nestjs/common';
import { APP_FILTER } from '@nestjs/core';
import type { AppConfig } from '../config/app-config';
import { APP_CONFIG, LOG_WRITER, type LogWriter } from './common.tokens';
import { GlobalExceptionFilter } from './errors/global-exception.filter';
import { JsonLogger, defaultLogWriter } from './logging/json-logger';
import { KeyedMutex } from './mutex/keyed-mutex';

export interface CommonModuleOptions {
  logWriter?: LogWriter;
}

@Global()
@Module({})
export class CommonModule {
  static register(
    config: AppConfig,
    options: CommonModuleOptions = {},
  ): DynamicModule {
    return {
      module: CommonModule,
      providers: [
        { provide: APP_CONFIG, useValue: config },
        {
          provide: LOG_WRITER,
          useValue: options.logWriter ?? defaultLogWriter,
        },
        {
          provide: JsonLogger,
          inject: [APP_CONFIG, LOG_WRITER],
          useFactory: (cfg: AppConfig, writer: LogWriter) =>
            new JsonLogger(cfg, writer),
        },
        KeyedMutex,
        { provide: APP_FILTER, useClass: GlobalExceptionFilter },
      ],
      exports: [APP_CONFIG, LOG_WRITER, JsonLogger, KeyedMutex],
    };
  }
}
