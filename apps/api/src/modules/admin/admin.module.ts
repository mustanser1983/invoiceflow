import { Module } from '@nestjs/common';
import { AdminContextInterceptor } from './admin-context.js';
import { AdminController } from './admin.controller.js';
import { AdminService } from './admin.service.js';

@Module({
  controllers: [AdminController],
  providers: [AdminService, AdminContextInterceptor],
})
export class AdminModule {}
