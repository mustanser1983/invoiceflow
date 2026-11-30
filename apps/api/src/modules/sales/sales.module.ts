import { Module } from '@nestjs/common';
import { InvoicesService } from './invoices.service.js';
import { QuotationsService } from './quotations.service.js';
import { InvoicesController, QuotationsController } from './sales.controller.js';

@Module({
  controllers: [InvoicesController, QuotationsController],
  providers: [InvoicesService, QuotationsService],
  exports: [InvoicesService],
})
export class SalesModule {}
