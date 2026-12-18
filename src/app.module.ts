import { Module, type DynamicModule } from '@nestjs/common';
import { ThrottlerModule } from '@nestjs/throttler';
import type { AppConfig } from './config/app-config';
import { APP_CONFIG } from './common/common.tokens';
import { AuthModule } from './auth/auth.module';
import { BookingsModule } from './bookings/bookings.module';
import { CommonModule } from './common/common.module';
import type { LogWriter } from './common/common.tokens';
import { ConfirmationsModule } from './confirmations/confirmations.module';
import { DeliveryModule } from './delivery/delivery.module';
import {
  GuestChannelModule,
  type GuestChannelFactory,
} from './guest-channel/guest-channel.module';
import { HealthModule } from './health/health.module';
import { IdempotencyModule } from './idempotency/idempotency.module';
import { StorageModule } from './storage/storage.module';

export interface AppModuleOptions {
  logWriter?: LogWriter;
  guestChannelFactory?: GuestChannelFactory;
}

@Module({})
export class AppModule {
  static register(
    config: AppConfig,
    options: AppModuleOptions = {},
  ): DynamicModule {
    return {
      module: AppModule,
      imports: [
        CommonModule.register(config, { logWriter: options.logWriter }),
        ThrottlerModule.forRootAsync({
          inject: [APP_CONFIG],
          useFactory: (cfg: AppConfig) => ({
            throttlers: [
              {
                name: 'default',
                ttl: cfg.rateLimitTtlMs,
                limit: cfg.rateLimitLimit,
              },
            ],
          }),
        }),
        StorageModule,
        IdempotencyModule,
        GuestChannelModule.register(options.guestChannelFactory),
        AuthModule,
        DeliveryModule,
        BookingsModule,
        // HealthModule must be imported before ConfirmationsModule so the
        // static GET /health route is registered before GET /:code.
        HealthModule,
        ConfirmationsModule,
      ],
    };
  }
}
