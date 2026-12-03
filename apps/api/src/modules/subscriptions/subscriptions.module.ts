import { Module } from '@nestjs/common';
import { SubscriptionController } from './subscriptions.controller.js';
import { SubscriptionsService } from './subscriptions.service.js';

@Module({
  controllers: [SubscriptionController],
  providers: [SubscriptionsService],
})
export class SubscriptionsModule {}
