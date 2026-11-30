import { Module } from '@nestjs/common';
import { BankAccountsController } from '../banking/banking.controller.js';
import { BankingService } from '../banking/banking.service.js';
import { ReceivablesController } from '../receivables/receivables.controller.js';
import { ReceivablesService } from '../receivables/receivables.service.js';
import { SalesModule } from '../sales/sales.module.js';
import { ReceiptsController } from './receipts.controller.js';
import { ReceiptsService } from './receipts.service.js';

/** Collections: bank/cash accounts, receipts and customer balances (Sprint 5). */
@Module({
  imports: [SalesModule],
  controllers: [BankAccountsController, ReceiptsController, ReceivablesController],
  providers: [BankingService, ReceiptsService, ReceivablesService],
})
export class ReceiptsModule {}
