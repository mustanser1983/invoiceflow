import {
  Body,
  Controller,
  Delete,
  Get,
  Headers,
  HttpCode,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  Query,
} from '@nestjs/common';
import { RequirePermissions } from '../../common/context/decorators.js';
import { Idempotent } from '../../common/idempotency.interceptor.js';
import type { Paginated } from '../../common/pagination.js';
import { ZodValidationPipe } from '../../common/zod-validation.pipe.js';
import {
  openingBalanceSchema,
  outstandingQuerySchema,
  statementQuerySchema,
  type OpeningBalanceInput,
  type OutstandingQuery,
  type StatementQuery,
} from '../receivables/receivables.dto.js';
import { parseIfMatch } from '../sales/versioning.js';
import { BillsService, type BillView } from './bills.service.js';
import { ExpensesService, type ExpenseView } from './expenses.service.js';
import { PayablesService } from './payables.service.js';
import {
  allocatePaymentSchema,
  createBillSchema,
  createExpenseSchema,
  createSupplierPaymentSchema,
  duplicateBillQuerySchema,
  listBillsSchema,
  listExpensesSchema,
  listSupplierPaymentsSchema,
  updateBillSchema,
  updateExpenseSchema,
  voidSchema,
  type AllocatePaymentInput,
  type CreateBillInput,
  type CreateExpenseInput,
  type CreateSupplierPaymentInput,
  type DuplicateBillQuery,
  type ListBillsQuery,
  type ListExpensesQuery,
  type ListSupplierPaymentsQuery,
  type UpdateBillInput,
  type UpdateExpenseInput,
  type VoidInput,
} from './purchases.dto.js';
import { SupplierPaymentsService, type SupplierPaymentView } from './supplier-payments.service.js';

const uuid = new ParseUUIDPipe();

/** Purchase bills. Tenant-scoped through X-Tenant-Id; 🔒 routes need an Idempotency-Key. */
@Controller('purchases')
export class BillsController {
  constructor(private readonly bills: BillsService) {}

  @Get()
  @RequirePermissions('purchase.view')
  list(
    @Query(new ZodValidationPipe(listBillsSchema)) q: ListBillsQuery,
  ): Promise<Paginated<BillView>> {
    return this.bills.list(q);
  }

  @Get('duplicates')
  @RequirePermissions('purchase.view')
  duplicates(@Query(new ZodValidationPipe(duplicateBillQuerySchema)) q: DuplicateBillQuery) {
    return this.bills.findDuplicates(q);
  }

  @Get(':id')
  @RequirePermissions('purchase.view')
  get(@Param('id', uuid) id: string): Promise<BillView> {
    return this.bills.get(id);
  }

  @Post()
  @RequirePermissions('purchase.create')
  create(@Body(new ZodValidationPipe(createBillSchema)) body: CreateBillInput): Promise<BillView> {
    return this.bills.create(body);
  }

  @Patch(':id')
  @RequirePermissions('purchase.create')
  update(
    @Param('id', uuid) id: string,
    @Headers('if-match') ifMatch: string | undefined,
    @Body(new ZodValidationPipe(updateBillSchema)) body: UpdateBillInput,
  ): Promise<BillView> {
    return this.bills.update(id, parseIfMatch(ifMatch), body);
  }

  @Delete(':id')
  @HttpCode(204)
  @RequirePermissions('purchase.create')
  async remove(@Param('id', uuid) id: string): Promise<void> {
    await this.bills.deleteDraft(id);
  }

  @Post(':id/post')
  @HttpCode(200)
  @Idempotent()
  @RequirePermissions('purchase.post')
  post(@Param('id', uuid) id: string): Promise<BillView> {
    return this.bills.post(id);
  }

  @Post(':id/void')
  @HttpCode(200)
  @Idempotent()
  @RequirePermissions('purchase.void')
  void(
    @Param('id', uuid) id: string,
    @Body(new ZodValidationPipe(voidSchema)) body: VoidInput,
  ): Promise<BillView> {
    return this.bills.void(id, body);
  }
}

@Controller('supplier-payments')
export class SupplierPaymentsController {
  constructor(private readonly payments: SupplierPaymentsService) {}

  @Get()
  @RequirePermissions('supplier_payment.view')
  list(
    @Query(new ZodValidationPipe(listSupplierPaymentsSchema)) q: ListSupplierPaymentsQuery,
  ): Promise<Paginated<SupplierPaymentView>> {
    return this.payments.list(q);
  }

  @Get(':id')
  @RequirePermissions('supplier_payment.view')
  get(@Param('id', uuid) id: string): Promise<SupplierPaymentView> {
    return this.payments.get(id);
  }

  @Post()
  @Idempotent()
  @RequirePermissions('supplier_payment.create')
  create(
    @Body(new ZodValidationPipe(createSupplierPaymentSchema)) body: CreateSupplierPaymentInput,
  ): Promise<SupplierPaymentView> {
    return this.payments.create(body);
  }

  @Post(':id/allocate')
  @HttpCode(200)
  @Idempotent()
  @RequirePermissions('supplier_payment.create')
  allocate(
    @Param('id', uuid) id: string,
    @Body(new ZodValidationPipe(allocatePaymentSchema)) body: AllocatePaymentInput,
  ): Promise<SupplierPaymentView> {
    return this.payments.allocate(id, body);
  }

  @Post(':id/void')
  @HttpCode(200)
  @Idempotent()
  @RequirePermissions('supplier_payment.void')
  void(
    @Param('id', uuid) id: string,
    @Body(new ZodValidationPipe(voidSchema)) body: VoidInput,
  ): Promise<SupplierPaymentView> {
    return this.payments.void(id, body);
  }
}

/** Supplier balance endpoints, under /suppliers/:id. */
@Controller('suppliers/:id')
export class PayablesController {
  constructor(private readonly payables: PayablesService) {}

  @Post('opening-balance')
  @Idempotent()
  @RequirePermissions('supplier.update')
  openingBalance(
    @Param('id', uuid) id: string,
    @Body(new ZodValidationPipe(openingBalanceSchema)) body: OpeningBalanceInput,
  ): Promise<BillView> {
    return this.payables.createOpeningBalance(id, body);
  }

  @Get('outstanding')
  @RequirePermissions('supplier.view')
  outstanding(
    @Param('id', uuid) id: string,
    @Query(new ZodValidationPipe(outstandingQuerySchema)) q: OutstandingQuery,
  ) {
    return this.payables.outstanding(id, q);
  }

  @Get('statement')
  @RequirePermissions('supplier.view')
  statement(
    @Param('id', uuid) id: string,
    @Query(new ZodValidationPipe(statementQuerySchema)) q: StatementQuery,
  ) {
    return this.payables.statement(id, q);
  }
}

@Controller('expenses')
export class ExpensesController {
  constructor(private readonly expenses: ExpensesService) {}

  @Get()
  @RequirePermissions('expense.view')
  list(
    @Query(new ZodValidationPipe(listExpensesSchema)) q: ListExpensesQuery,
  ): Promise<Paginated<ExpenseView>> {
    return this.expenses.list(q);
  }

  /** EXP-005: record and post in one step. */
  @Post('quick')
  @Idempotent()
  @RequirePermissions('expense.create', 'expense.post')
  quick(
    @Body(new ZodValidationPipe(createExpenseSchema)) body: CreateExpenseInput,
  ): Promise<ExpenseView> {
    return this.expenses.quick(body);
  }

  @Get(':id')
  @RequirePermissions('expense.view')
  get(@Param('id', uuid) id: string): Promise<ExpenseView> {
    return this.expenses.get(id);
  }

  @Post()
  @RequirePermissions('expense.create')
  create(
    @Body(new ZodValidationPipe(createExpenseSchema)) body: CreateExpenseInput,
  ): Promise<ExpenseView> {
    return this.expenses.create(body);
  }

  @Patch(':id')
  @RequirePermissions('expense.create')
  update(
    @Param('id', uuid) id: string,
    @Headers('if-match') ifMatch: string | undefined,
    @Body(new ZodValidationPipe(updateExpenseSchema)) body: UpdateExpenseInput,
  ): Promise<ExpenseView> {
    return this.expenses.update(id, parseIfMatch(ifMatch), body);
  }

  @Delete(':id')
  @HttpCode(204)
  @RequirePermissions('expense.create')
  async remove(@Param('id', uuid) id: string): Promise<void> {
    await this.expenses.deleteDraft(id);
  }

  @Post(':id/post')
  @HttpCode(200)
  @Idempotent()
  @RequirePermissions('expense.post')
  post(@Param('id', uuid) id: string): Promise<ExpenseView> {
    return this.expenses.post(id);
  }

  @Post(':id/void')
  @HttpCode(200)
  @Idempotent()
  @RequirePermissions('expense.void')
  void(
    @Param('id', uuid) id: string,
    @Body(new ZodValidationPipe(voidSchema)) body: VoidInput,
  ): Promise<ExpenseView> {
    return this.expenses.void(id, body);
  }
}
