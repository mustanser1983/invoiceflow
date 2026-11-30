import {
  Body,
  Controller,
  Get,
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
  createAccountSchema,
  createBankTransactionSchema,
  createTransferSchema,
  listAccountsSchema,
  listAllTransactionsSchema,
  listTransactionsSchema,
  listTransfersSchema,
  reverseSchema,
  updateAccountSchema,
  type CreateAccountInput,
  type CreateBankTransactionInput,
  type CreateTransferInput,
  type ListAccountsQuery,
  type ListAllTransactionsQuery,
  type ListTransactionsQuery,
  type ListTransfersQuery,
  type ReverseInput,
  type UpdateAccountInput,
} from './banking.dto.js';
import { BankingService, type AccountView } from './banking.service.js';
import {
  BankTransactionsService,
  type TransactionView,
  type TransferView,
} from './bank-transactions.service.js';

const uuid = new ParseUUIDPipe();

/** Bank and cash accounts, tenant-scoped through X-Tenant-Id. */
@Controller('bank-accounts')
export class BankAccountsController {
  constructor(
    private readonly banking: BankingService,
    private readonly transactions: BankTransactionsService,
  ) {}

  @Get()
  @RequirePermissions('bank.view')
  list(
    @Query(new ZodValidationPipe(listAccountsSchema)) query: ListAccountsQuery,
  ): Promise<AccountView[]> {
    return this.banking.list(query);
  }

  @Get(':id')
  @RequirePermissions('bank.view')
  get(@Param('id', uuid) id: string): Promise<AccountView> {
    return this.banking.get(id);
  }

  /** BNK-006: movements with a running balance. */
  @Get(':id/transactions')
  @RequirePermissions('bank.view')
  accountTransactions(
    @Param('id', uuid) id: string,
    @Query(new ZodValidationPipe(listTransactionsSchema)) query: ListTransactionsQuery,
  ) {
    return this.transactions.accountTransactions(id, query);
  }

  @Post()
  @RequirePermissions('bank.manage')
  create(
    @Body(new ZodValidationPipe(createAccountSchema)) body: CreateAccountInput,
  ): Promise<AccountView> {
    return this.banking.create(body);
  }

  @Patch(':id')
  @RequirePermissions('bank.manage')
  update(
    @Param('id', uuid) id: string,
    @Body(new ZodValidationPipe(updateAccountSchema)) body: UpdateAccountInput,
  ): Promise<AccountView> {
    return this.banking.update(id, body);
  }
}

@Controller('bank-transactions')
export class BankTransactionsController {
  constructor(private readonly transactions: BankTransactionsService) {}

  @Get()
  @RequirePermissions('bank.view')
  list(
    @Query(new ZodValidationPipe(listAllTransactionsSchema)) query: ListAllTransactionsQuery,
  ): Promise<Paginated<TransactionView>> {
    return this.transactions.listAll(query);
  }

  @Post()
  @Idempotent()
  @RequirePermissions('bank.transaction.create')
  create(
    @Body(new ZodValidationPipe(createBankTransactionSchema)) body: CreateBankTransactionInput,
  ): Promise<TransactionView> {
    return this.transactions.create(body);
  }

  @Post(':id/reverse')
  @HttpCode(200)
  @Idempotent()
  @RequirePermissions('bank.transaction.create')
  reverse(
    @Param('id', uuid) id: string,
    @Body(new ZodValidationPipe(reverseSchema)) body: ReverseInput,
  ): Promise<TransactionView> {
    return this.transactions.reverse(id, body);
  }
}

@Controller('bank-transfers')
export class BankTransfersController {
  constructor(private readonly transactions: BankTransactionsService) {}

  @Get()
  @RequirePermissions('bank.view')
  list(
    @Query(new ZodValidationPipe(listTransfersSchema)) query: ListTransfersQuery,
  ): Promise<Paginated<TransferView>> {
    return this.transactions.listTransfers(query);
  }

  @Post()
  @Idempotent()
  @RequirePermissions('bank.transfer.create')
  create(
    @Body(new ZodValidationPipe(createTransferSchema)) body: CreateTransferInput,
  ): Promise<TransferView> {
    return this.transactions.createTransfer(body);
  }

  @Post(':id/void')
  @HttpCode(200)
  @Idempotent()
  @RequirePermissions('bank.transfer.create')
  void(
    @Param('id', uuid) id: string,
    @Body(new ZodValidationPipe(reverseSchema)) body: ReverseInput,
  ): Promise<TransferView> {
    return this.transactions.voidTransfer(id, body);
  }
}
