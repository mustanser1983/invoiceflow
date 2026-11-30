import { Module } from '@nestjs/common';
import {
  BankAccountsController,
  BankTransactionsController,
  BankTransfersController,
} from '../banking/banking.controller.js';
import { BankTransactionsService } from '../banking/bank-transactions.service.js';
import { BankingService } from '../banking/banking.service.js';
import { ReceivablesController } from '../receivables/receivables.controller.js';
import { ReceivablesService } from '../receivables/receivables.service.js';
import { SalesModule } from '../sales/sales.module.js';
import { ReceiptsController } from './receipts.controller.js';
import { ReceiptsService } from './receipts.service.js';

/** Banking and collections: accounts, transactions, transfers, receipts, customer balances. */
@Module({
  imports: [SalesModule],
  controllers: [
    BankAccountsController,
    BankTransactionsController,
    BankTransfersController,
    ReceiptsController,
    ReceivablesController,
  ],
  providers: [BankingService, BankTransactionsService, ReceiptsService, ReceivablesService],
})
export class ReceiptsModule {}
