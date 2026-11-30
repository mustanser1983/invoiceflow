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
import type { CalcResult } from '../calc/vat-calculator.js';
import {
  cancelInvoiceSchema,
  createInvoiceSchema,
  listInvoicesSchema,
  updateInvoiceSchema,
  type CancelInvoiceInput,
  type CreateInvoiceInput,
  type ListInvoicesQuery,
  type UpdateInvoiceInput,
} from './invoices.dto.js';
import { InvoicesService, type InvoiceView } from './invoices.service.js';
import {
  convertQuotationSchema,
  createQuotationSchema,
  listQuotationsSchema,
  updateQuotationSchema,
  type ConvertQuotationInput,
  type CreateQuotationInput,
  type ListQuotationsQuery,
  type UpdateQuotationInput,
} from './quotations.dto.js';
import { QuotationsService, type QuotationView } from './quotations.service.js';
import { parseIfMatch } from './versioning.js';

const uuid = new ParseUUIDPipe();

/** Tenant-scoped through X-Tenant-Id. 🔒 routes need an Idempotency-Key. */
@Controller('invoices')
export class InvoicesController {
  constructor(private readonly invoices: InvoicesService) {}

  @Get()
  @RequirePermissions('invoice.view')
  list(
    @Query(new ZodValidationPipe(listInvoicesSchema)) query: ListInvoicesQuery,
  ): Promise<Paginated<InvoiceView>> {
    return this.invoices.list(query);
  }

  @Post('calculate')
  @HttpCode(200)
  @RequirePermissions('invoice.create')
  calculate(
    @Body(new ZodValidationPipe(createInvoiceSchema)) body: CreateInvoiceInput,
  ): Promise<CalcResult> {
    return this.invoices.calculate(body);
  }

  @Get(':id')
  @RequirePermissions('invoice.view')
  get(@Param('id', uuid) id: string): Promise<InvoiceView> {
    return this.invoices.get(id);
  }

  @Post()
  @RequirePermissions('invoice.create')
  create(
    @Body(new ZodValidationPipe(createInvoiceSchema)) body: CreateInvoiceInput,
  ): Promise<InvoiceView> {
    return this.invoices.create(body);
  }

  @Patch(':id')
  @RequirePermissions('invoice.update')
  update(
    @Param('id', uuid) id: string,
    @Headers('if-match') ifMatch: string | undefined,
    @Body(new ZodValidationPipe(updateInvoiceSchema)) body: UpdateInvoiceInput,
  ): Promise<InvoiceView> {
    return this.invoices.update(id, parseIfMatch(ifMatch), body);
  }

  @Delete(':id')
  @HttpCode(204)
  @RequirePermissions('invoice.update')
  async remove(@Param('id', uuid) id: string): Promise<void> {
    await this.invoices.deleteDraft(id);
  }

  @Post(':id/issue')
  @HttpCode(200)
  @Idempotent()
  @RequirePermissions('invoice.issue')
  issue(@Param('id', uuid) id: string): Promise<InvoiceView> {
    return this.invoices.issue(id);
  }

  @Post(':id/cancel')
  @HttpCode(200)
  @Idempotent()
  @RequirePermissions('invoice.cancel')
  cancel(
    @Param('id', uuid) id: string,
    @Body(new ZodValidationPipe(cancelInvoiceSchema)) body: CancelInvoiceInput,
  ): Promise<InvoiceView> {
    return this.invoices.cancel(id, body);
  }
}

@Controller('quotations')
export class QuotationsController {
  constructor(private readonly quotations: QuotationsService) {}

  @Get()
  @RequirePermissions('quotation.view')
  list(
    @Query(new ZodValidationPipe(listQuotationsSchema)) query: ListQuotationsQuery,
  ): Promise<Paginated<QuotationView>> {
    return this.quotations.list(query);
  }

  @Post('calculate')
  @HttpCode(200)
  @RequirePermissions('quotation.create')
  calculate(
    @Body(new ZodValidationPipe(createQuotationSchema)) body: CreateQuotationInput,
  ): Promise<CalcResult> {
    return this.quotations.calculate(body);
  }

  @Get(':id')
  @RequirePermissions('quotation.view')
  get(@Param('id', uuid) id: string): Promise<QuotationView> {
    return this.quotations.get(id);
  }

  @Post()
  @RequirePermissions('quotation.create')
  create(
    @Body(new ZodValidationPipe(createQuotationSchema)) body: CreateQuotationInput,
  ): Promise<QuotationView> {
    return this.quotations.create(body);
  }

  @Patch(':id')
  @RequirePermissions('quotation.update')
  update(
    @Param('id', uuid) id: string,
    @Headers('if-match') ifMatch: string | undefined,
    @Body(new ZodValidationPipe(updateQuotationSchema)) body: UpdateQuotationInput,
  ): Promise<QuotationView> {
    return this.quotations.update(id, parseIfMatch(ifMatch), body);
  }

  @Delete(':id')
  @HttpCode(204)
  @RequirePermissions('quotation.update')
  async remove(@Param('id', uuid) id: string): Promise<void> {
    await this.quotations.deleteDraft(id);
  }

  @Post(':id/send')
  @HttpCode(200)
  @RequirePermissions('quotation.send')
  send(@Param('id', uuid) id: string): Promise<QuotationView> {
    return this.quotations.send(id);
  }

  @Post(':id/accept')
  @HttpCode(200)
  @RequirePermissions('quotation.update')
  accept(@Param('id', uuid) id: string): Promise<QuotationView> {
    return this.quotations.accept(id);
  }

  @Post(':id/reject')
  @HttpCode(200)
  @RequirePermissions('quotation.update')
  reject(@Param('id', uuid) id: string): Promise<QuotationView> {
    return this.quotations.reject(id);
  }

  @Post(':id/convert')
  @Idempotent()
  @RequirePermissions('quotation.convert', 'invoice.create')
  convert(
    @Param('id', uuid) id: string,
    @Body(new ZodValidationPipe(convertQuotationSchema)) body: ConvertQuotationInput,
  ): Promise<InvoiceView> {
    return this.quotations.convert(id, body);
  }
}
