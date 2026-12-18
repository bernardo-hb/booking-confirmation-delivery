import { Module, type DynamicModule } from '@nestjs/common';
import type { AppConfig, GuestMode } from '../config/app-config';
import { APP_CONFIG } from '../common/common.tokens';
import { JsonLogger } from '../common/logging/json-logger';
import { UnitOfWork } from '../storage/unit-of-work';
import { GUEST_CHANNEL, type GuestChannel } from './guest-channel.types';
import { InMemoryGuestChannel } from './in-memory-guest-channel';

export type GuestChannelFactory = (
  uow: UnitOfWork,
  mode: GuestMode,
  logger: JsonLogger,
) => GuestChannel;

@Module({})
export class GuestChannelModule {
  static register(factory?: GuestChannelFactory): DynamicModule {
    return {
      global: true,
      module: GuestChannelModule,
      providers: [
        {
          provide: GUEST_CHANNEL,
          inject: [UnitOfWork, APP_CONFIG, JsonLogger],
          useFactory: (
            uow: UnitOfWork,
            config: AppConfig,
            logger: JsonLogger,
          ): GuestChannel =>
            factory
              ? factory(uow, config.guestMode, logger)
              : new InMemoryGuestChannel(config.guestMode, uow, logger),
        },
      ],
      exports: [GUEST_CHANNEL],
    };
  }
}
