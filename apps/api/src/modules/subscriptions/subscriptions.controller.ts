import { Body, Controller, Get, Post } from '@nestjs/common';
import { AllowWhenSuspended, RequirePermissions } from '../../common/context/decorators.js';
import { ZodValidationPipe } from '../../common/zod-validation.pipe.js';
import {
  changeRequestSchema,
  SubscriptionsService,
  type ChangeRequestInput,
} from './subscriptions.service.js';

/** The business's subscription (SUB-008), tenant-scoped through X-Tenant-Id. */
@Controller('subscription')
export class SubscriptionController {
  constructor(private readonly subscriptions: SubscriptionsService) {}

  @Get()
  @RequirePermissions('subscription.view')
  current() {
    return this.subscriptions.current();
  }

  @Get('plans')
  @RequirePermissions('subscription.view')
  plans() {
    return this.subscriptions.plans();
  }

  @Post('change-request')
  @AllowWhenSuspended()
  @RequirePermissions('subscription.manage')
  changeRequest(@Body(new ZodValidationPipe(changeRequestSchema)) body: ChangeRequestInput) {
    return this.subscriptions.requestChange(body);
  }
}
