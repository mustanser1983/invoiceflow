import { Body, Controller, Get, Param, ParseUUIDPipe, Patch, Post, Query } from '@nestjs/common';
import { RequirePermissions } from '../../common/context/decorators.js';
import { ZodValidationPipe } from '../../common/zod-validation.pipe.js';
import {
  createAccountSchema,
  listAccountsSchema,
  updateAccountSchema,
  type CreateAccountInput,
  type ListAccountsQuery,
  type UpdateAccountInput,
} from './banking.dto.js';
import { BankingService, type AccountView } from './banking.service.js';

/** Bank and cash accounts, tenant-scoped through X-Tenant-Id. */
@Controller('bank-accounts')
export class BankAccountsController {
  constructor(private readonly banking: BankingService) {}

  @Get()
  @RequirePermissions('bank.view')
  list(
    @Query(new ZodValidationPipe(listAccountsSchema)) query: ListAccountsQuery,
  ): Promise<AccountView[]> {
    return this.banking.list(query);
  }

  @Get(':id')
  @RequirePermissions('bank.view')
  get(@Param('id', new ParseUUIDPipe()) id: string): Promise<AccountView> {
    return this.banking.get(id);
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
    @Param('id', new ParseUUIDPipe()) id: string,
    @Body(new ZodValidationPipe(updateAccountSchema)) body: UpdateAccountInput,
  ): Promise<AccountView> {
    return this.banking.update(id, body);
  }
}
