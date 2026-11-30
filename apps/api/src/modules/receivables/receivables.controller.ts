import { Body, Controller, Get, Param, ParseUUIDPipe, Post, Query } from '@nestjs/common';
import { RequirePermissions } from '../../common/context/decorators.js';
import { Idempotent } from '../../common/idempotency.interceptor.js';
import { ZodValidationPipe } from '../../common/zod-validation.pipe.js';
import type { InvoiceView } from '../sales/invoices.service.js';
import {
  openingBalanceSchema,
  outstandingQuerySchema,
  statementQuerySchema,
  type OpeningBalanceInput,
  type OutstandingQuery,
  type StatementQuery,
} from './receivables.dto.js';
import {
  ReceivablesService,
  type OutstandingView,
  type StatementView,
} from './receivables.service.js';

const uuid = new ParseUUIDPipe();

/** Customer balance endpoints, under /customers/:id. Tenant-scoped through X-Tenant-Id. */
@Controller('customers/:id')
export class ReceivablesController {
  constructor(private readonly receivables: ReceivablesService) {}

  @Post('opening-balance')
  @Idempotent()
  @RequirePermissions('customer.update')
  openingBalance(
    @Param('id', uuid) id: string,
    @Body(new ZodValidationPipe(openingBalanceSchema)) body: OpeningBalanceInput,
  ): Promise<InvoiceView> {
    return this.receivables.createOpeningBalance(id, body);
  }

  @Get('outstanding')
  @RequirePermissions('customer.view')
  outstanding(
    @Param('id', uuid) id: string,
    @Query(new ZodValidationPipe(outstandingQuerySchema)) query: OutstandingQuery,
  ): Promise<OutstandingView> {
    return this.receivables.outstanding(id, query);
  }

  @Get('statement')
  @RequirePermissions('customer.view')
  statement(
    @Param('id', uuid) id: string,
    @Query(new ZodValidationPipe(statementQuerySchema)) query: StatementQuery,
  ): Promise<StatementView> {
    return this.receivables.statement(id, query);
  }
}
