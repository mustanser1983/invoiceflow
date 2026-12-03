import { Module } from '@nestjs/common';
import { ReportsController, TaxPeriodsController } from './reports.controller.js';
import { ReportsService } from './reports.service.js';

@Module({
  controllers: [ReportsController, TaxPeriodsController],
  providers: [ReportsService],
})
export class ReportsModule {}
