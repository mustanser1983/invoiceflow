import { Body, Controller, Get, HttpCode, Param, ParseUUIDPipe, Post, Query } from '@nestjs/common';
import { RequirePermissions } from '../../common/context/decorators.js';
import { Idempotent } from '../../common/idempotency.interceptor.js';
import type { Paginated } from '../../common/pagination.js';
import { ZodValidationPipe } from '../../common/zod-validation.pipe.js';
import {
  allocateReceiptSchema,
  createReceiptSchema,
  listReceiptsSchema,
  voidReceiptSchema,
  type AllocateReceiptInput,
  type CreateReceiptInput,
  type ListReceiptsQuery,
  type VoidReceiptInput,
} from './receipts.dto.js';
import { ReceiptsService, type ReceiptView } from './receipts.service.js';

const uuid = new ParseUUIDPipe();

/** Customer receipts, tenant-scoped through X-Tenant-Id. 🔒 routes need an Idempotency-Key. */
@Controller('receipts')
export class ReceiptsController {
  constructor(private readonly receipts: ReceiptsService) {}

  @Get()
  @RequirePermissions('receipt.view')
  list(
    @Query(new ZodValidationPipe(listReceiptsSchema)) query: ListReceiptsQuery,
  ): Promise<Paginated<ReceiptView>> {
    return this.receipts.list(query);
  }

  @Get(':id')
  @RequirePermissions('receipt.view')
  get(@Param('id', uuid) id: string): Promise<ReceiptView> {
    return this.receipts.get(id);
  }

  @Post()
  @Idempotent()
  @RequirePermissions('receipt.create')
  create(
    @Body(new ZodValidationPipe(createReceiptSchema)) body: CreateReceiptInput,
  ): Promise<ReceiptView> {
    return this.receipts.create(body);
  }

  @Post(':id/allocate')
  @HttpCode(200)
  @Idempotent()
  @RequirePermissions('receipt.allocate')
  allocate(
    @Param('id', uuid) id: string,
    @Body(new ZodValidationPipe(allocateReceiptSchema)) body: AllocateReceiptInput,
  ): Promise<ReceiptView> {
    return this.receipts.allocate(id, body);
  }

  @Post(':id/void')
  @HttpCode(200)
  @Idempotent()
  @RequirePermissions('receipt.void')
  void(
    @Param('id', uuid) id: string,
    @Body(new ZodValidationPipe(voidReceiptSchema)) body: VoidReceiptInput,
  ): Promise<ReceiptView> {
    return this.receipts.void(id, body);
  }
}
