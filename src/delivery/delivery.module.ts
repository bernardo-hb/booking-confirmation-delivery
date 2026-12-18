import { Module } from '@nestjs/common';
import { DeliveryController } from './delivery.controller';
import { DeliveryService } from './delivery.service';
import { DeliveryWorker } from './delivery.worker';

@Module({
  controllers: [DeliveryController],
  providers: [DeliveryService, DeliveryWorker],
  exports: [DeliveryService],
})
export class DeliveryModule {}
