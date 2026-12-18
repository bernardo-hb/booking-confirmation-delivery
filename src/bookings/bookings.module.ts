import { Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module';
import { IdempotencyModule } from '../idempotency/idempotency.module';
import { ApiKeyThrottlerGuard } from './api-key-throttler.guard';
import { BookingsController } from './bookings.controller';
import { BookingsService } from './bookings.service';

@Module({
  imports: [AuthModule, IdempotencyModule],
  controllers: [BookingsController],
  providers: [BookingsService, ApiKeyThrottlerGuard],
})
export class BookingsModule {}
