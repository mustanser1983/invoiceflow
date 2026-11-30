import { Module } from '@nestjs/common';
import { BillsService } from './bills.service.js';
import { ExpensesService } from './expenses.service.js';
import { PayablesService } from './payables.service.js';
import {
  BillsController,
  ExpensesController,
  PayablesController,
  SupplierPaymentsController,
} from './purchases.controller.js';
import { SupplierPaymentsService } from './supplier-payments.service.js';

/** Purchases: bills, supplier payments, supplier balances and expenses (Sprint 6). */
@Module({
  controllers: [
    BillsController,
    SupplierPaymentsController,
    PayablesController,
    ExpensesController,
  ],
  providers: [BillsService, SupplierPaymentsService, PayablesService, ExpensesService],
})
export class PurchasesModule {}
