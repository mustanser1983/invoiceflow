import {
  BadRequestException,
  ConflictException,
  HttpException,
  HttpStatus,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import {
  and,
  asc,
  count,
  desc,
  eq,
  gte,
  ilike,
  inArray,
  isNull,
  lte,
  or,
  sql,
  type SQL,
} from 'drizzle-orm';
import { randomUUID } from 'node:crypto';
import {
  bankTransactions,
  customers,
  invoices,
  receiptAllocations,
  receipts,
  type InvoiceStatus,
} from '../../infrastructure/db/schema/index.js';
import type { Tx } from '../../infrastructure/db/transaction-manager.js';
import { ctx, currentTenant, currentUser } from '../../common/context/request-context.js';
import { fmt, m, store, sum, type MoneyValue } from '../../common/money.js';
import { likePattern, Paginated } from '../../common/pagination.js';
import { AuditService } from '../audit/audit.service.js';
import { loadPostingAccount } from '../banking/banking.service.js';
import { allocateNumber } from '../numbering/numbering.js';
import { loadCustomer, loadTenantSalesContext } from '../sales/document-builder.js';
import { todayIn } from '../sales/dates.js';
import type {
  AllocateReceiptInput,
  AllocationInput,
  CreateReceiptInput,
  ListReceiptsQuery,
  VoidReceiptInput,
} from './receipts.dto.js';

type ReceiptRow = typeof receipts.$inferSelect;

export interface AllocationView {
  id: string;
  invoiceId: string;
  invoiceNumber: string | null;
  allocatedAmount: string;
  allocationDate: string;
  reversedAt: Date | null;
}

export interface ReceiptView extends Omit<ReceiptRow, 'tenantId'> {
  customer: { id: string; code: string; name: string };
  allocations?: AllocationView[];
}

const notFound = () => new NotFoundException({ code: 'NOT_FOUND', message: 'Receipt not found' });

/** 422: allocation larger than what is owed or what was received (RCP-004). */
const exceeds = (field: string, message: string) =>
  new HttpException(
    { code: 'ALLOCATION_EXCEEDS_BALANCE', message, details: [{ field, message }] },
    HttpStatus.UNPROCESSABLE_ENTITY,
  );

/** Invoice status from its settlement counters. */
export function settlementStatus(
  total: MoneyValue,
  paid: MoneyValue,
  credited: MoneyValue,
): InvoiceStatus {
  const settled = paid.plus(credited);
  if (settled.isZero()) return 'issued';
  return settled.greaterThanOrEqualTo(total) ? 'paid' : 'partially_paid';
}

/** Customer receipts: RCP-001 – RCP-009. */
@Injectable()
export class ReceiptsService {
  constructor(private readonly audit: AuditService) {}

  async list(query: ListReceiptsQuery): Promise<Paginated<ReceiptView>> {
    const { tx } = ctx();
    const filters: SQL[] = [eq(receipts.tenantId, currentTenant().id)];
    if (query.status !== 'all') filters.push(eq(receipts.status, query.status));
    if (query.customerId) filters.push(eq(receipts.customerId, query.customerId));
    if (query.paymentMethod) filters.push(eq(receipts.paymentMethod, query.paymentMethod));
    if (query.from) filters.push(gte(receipts.receiptDate, query.from));
    if (query.to) filters.push(lte(receipts.receiptDate, query.to));
    if (query.search) {
      const p = likePattern(query.search);
      filters.push(
        or(
          ilike(receipts.receiptNumber, p),
          ilike(receipts.reference, p),
          ilike(customers.name, p),
        )!,
      );
    }
    const where = and(...filters);
    const [{ total } = { total: 0 }] = await tx
      .select({ total: count() })
      .from(receipts)
      .innerJoin(customers, eq(customers.id, receipts.customerId))
      .where(where);
    const rows = await tx
      .select({
        receipt: receipts,
        customer: { id: customers.id, code: customers.code, name: customers.name },
      })
      .from(receipts)
      .innerJoin(customers, eq(customers.id, receipts.customerId))
      .where(where)
      .orderBy(desc(receipts.receiptDate), desc(receipts.createdAt))
      .limit(query.pageSize)
      .offset((query.page - 1) * query.pageSize);
    return Paginated.of(
      rows.map((r) => toView(r.receipt, r.customer)),
      total,
      query.page,
      query.pageSize,
    );
  }

  async get(id: string): Promise<ReceiptView> {
    const { tx } = ctx();
    const [row] = await tx
      .select({
        receipt: receipts,
        customer: { id: customers.id, code: customers.code, name: customers.name },
      })
      .from(receipts)
      .innerJoin(customers, eq(customers.id, receipts.customerId))
      .where(and(eq(receipts.tenantId, currentTenant().id), eq(receipts.id, id)))
      .limit(1);
    if (!row) throw notFound();
    const allocations = await tx
      .select({
        id: receiptAllocations.id,
        invoiceId: receiptAllocations.invoiceId,
        invoiceNumber: invoices.invoiceNumber,
        allocatedAmount: receiptAllocations.allocatedAmount,
        allocationDate: receiptAllocations.allocationDate,
        reversedAt: receiptAllocations.reversedAt,
      })
      .from(receiptAllocations)
      .innerJoin(invoices, eq(invoices.id, receiptAllocations.invoiceId))
      .where(eq(receiptAllocations.receiptId, id))
      .orderBy(asc(receiptAllocations.createdAt));
    return { ...toView(row.receipt, row.customer), allocations };
  }

  /**
   * RCP-001 – RCP-006: records money received, posts it to the bank/cash account and applies it
   * to invoices, all in one transaction. Anything not allocated stays as customer credit.
   */
  async create(input: CreateReceiptInput): Promise<ReceiptView> {
    const { tx } = ctx();
    const tenantId = currentTenant().id;
    const tenant = await loadTenantSalesContext(tx, tenantId);
    const customer = await loadCustomer(tx, tenantId, input.customerId);
    const account = await loadPostingAccount(
      tx,
      tenantId,
      input.bankAccountId,
      input.paymentMethod,
    );
    const receiptDate = input.receiptDate ?? todayIn(tenant.timezone);

    const id = randomUUID();
    const receiptNumber = await allocateNumber(tx, tenantId, 'receipt');
    await tx.insert(receipts).values({
      id,
      tenantId,
      customerId: customer.id,
      receiptNumber,
      receiptDate,
      paymentMethod: input.paymentMethod,
      bankAccountId: account.id,
      amount: input.amount,
      reference: input.reference ?? null,
      notes: input.notes ?? null,
      createdBy: currentUser().id,
    });
    await tx.insert(bankTransactions).values({
      tenantId,
      bankAccountId: account.id,
      transactionDate: receiptDate,
      transactionType: 'receipt',
      direction: 1,
      amount: input.amount,
      reference: input.reference ?? receiptNumber,
      description: `Receipt ${receiptNumber} from ${customer.name}`,
      sourceType: 'receipt',
      sourceId: id,
      createdBy: currentUser().id,
    });

    if (input.allocations?.length) {
      await this.applyAllocations(
        tx,
        await this.lockReceipt(tx, id),
        input.allocations,
        receiptDate,
      );
    }

    const created = await this.get(id);
    await this.audit.record({
      action: 'receipt.created',
      entityType: 'receipt',
      entityId: id,
      entityRef: receiptNumber,
      after: {
        customer: customer.name,
        amount: created.amount,
        account: account.accountName,
        allocations: (created.allocations ?? []).map((a) => ({
          invoice: a.invoiceNumber,
          amount: a.allocatedAmount,
        })),
      },
    });
    return created;
  }

  /** RCP-003: applies a receipt's unallocated credit to invoices later. */
  async allocate(id: string, input: AllocateReceiptInput): Promise<ReceiptView> {
    const { tx } = ctx();
    const receipt = await this.lockReceipt(tx, id);
    if (receipt.status !== 'posted') {
      throw new ConflictException({
        code: 'INVALID_STATE_TRANSITION',
        message: 'This receipt is void',
      });
    }
    const tenant = await loadTenantSalesContext(tx, currentTenant().id);
    await this.applyAllocations(tx, receipt, input.allocations, todayIn(tenant.timezone));
    const after = await this.get(id);
    await this.audit.record({
      action: 'receipt.allocated',
      entityType: 'receipt',
      entityId: id,
      entityRef: receipt.receiptNumber,
      after: { allocations: input.allocations },
    });
    return after;
  }

  /**
   * RCP-009: a posted receipt is voided, never edited or deleted. Its allocations are reversed,
   * the invoices reopen, and the bank/cash account gets a reversal entry.
   */
  async void(id: string, input: VoidReceiptInput): Promise<ReceiptView> {
    const { tx } = ctx();
    const tenantId = currentTenant().id;
    const receipt = await this.lockReceipt(tx, id);
    if (receipt.status === 'void') {
      throw new ConflictException({
        code: 'INVALID_STATE_TRANSITION',
        message: 'This receipt is already void',
      });
    }

    const active = await tx
      .select()
      .from(receiptAllocations)
      .where(and(eq(receiptAllocations.receiptId, id), isNull(receiptAllocations.reversedAt)));
    if (active.length > 0) {
      const locked = await this.lockInvoices(
        tx,
        active.map((a) => a.invoiceId),
      );
      for (const allocation of active) {
        const invoice = locked.get(allocation.invoiceId)!;
        const paid = m(invoice.amountPaid).minus(allocation.allocatedAmount);
        await tx
          .update(invoices)
          .set({
            amountPaid: store(paid),
            status: settlementStatus(m(invoice.totalAmount), paid, m(invoice.amountCredited)),
          })
          .where(eq(invoices.id, invoice.id));
        invoice.amountPaid = store(paid);
      }
      await tx
        .update(receiptAllocations)
        .set({ reversedAt: sql`now()` })
        .where(and(eq(receiptAllocations.receiptId, id), isNull(receiptAllocations.reversedAt)));
    }

    const [original] = await tx
      .select({ id: bankTransactions.id })
      .from(bankTransactions)
      .where(
        and(
          eq(bankTransactions.tenantId, tenantId),
          eq(bankTransactions.sourceType, 'receipt'),
          eq(bankTransactions.sourceId, id),
          eq(bankTransactions.transactionType, 'receipt'),
        ),
      )
      .limit(1);
    const tenant = await loadTenantSalesContext(tx, tenantId);
    await tx.insert(bankTransactions).values({
      tenantId,
      bankAccountId: receipt.bankAccountId,
      transactionDate: todayIn(tenant.timezone),
      transactionType: 'reversal',
      direction: -1,
      amount: receipt.amount,
      reference: receipt.receiptNumber,
      description: `Void of receipt ${receipt.receiptNumber}: ${input.reason}`,
      sourceType: 'receipt',
      sourceId: id,
      reversesId: original?.id ?? null,
      createdBy: currentUser().id,
    });

    await tx
      .update(receipts)
      .set({
        status: 'void',
        voidedAt: sql`now()`,
        voidedBy: currentUser().id,
        voidReason: input.reason,
      })
      .where(eq(receipts.id, id));

    await this.audit.record({
      action: 'receipt.voided',
      entityType: 'receipt',
      entityId: id,
      entityRef: receipt.receiptNumber,
      reason: input.reason,
      before: {
        status: 'posted',
        allocations: active.map((a) => ({ invoiceId: a.invoiceId, amount: a.allocatedAmount })),
      },
      after: { status: 'void' },
    });
    return this.get(id);
  }

  /**
   * RCP-002/RCP-004: applies amounts to the customer's open invoices. Invoices are locked in id
   * order (no deadlocks between concurrent receipts), each allocation must fit the invoice's
   * balance, and the total must fit the receipt's unallocated amount.
   */
  private async applyAllocations(
    tx: Tx,
    receipt: ReceiptRow,
    allocations: AllocationInput[],
    allocationDate: string,
  ): Promise<void> {
    const total = sum(allocations.map((a) => a.amount));
    const unallocated = m(receipt.amount).minus(receipt.allocatedAmount);
    if (total.greaterThan(unallocated)) {
      throw exceeds(
        'allocations',
        `You can allocate at most ${fmt(unallocated)} from this receipt`,
      );
    }

    const locked = await this.lockInvoices(
      tx,
      allocations.map((a) => a.invoiceId),
    );
    for (const [i, allocation] of allocations.entries()) {
      const field = `allocations.${i}`;
      const invoice = locked.get(allocation.invoiceId);
      if (!invoice || invoice.customerId !== receipt.customerId) {
        throw new BadRequestException({
          code: 'VALIDATION_ERROR',
          message: 'Invoice not found for this customer',
          details: [
            { field: `${field}.invoiceId`, message: 'Invoice not found for this customer' },
          ],
        });
      }
      if (invoice.status !== 'issued' && invoice.status !== 'partially_paid') {
        throw new ConflictException({
          code: 'INVALID_STATE_TRANSITION',
          message:
            `Invoice ${invoice.invoiceNumber ?? ''} is ${invoice.status} and can’t take a payment`.replace(
              '  ',
              ' ',
            ),
        });
      }
      const balance = m(invoice.totalAmount)
        .minus(invoice.amountPaid)
        .minus(invoice.amountCredited);
      if (m(allocation.amount).greaterThan(balance)) {
        throw exceeds(
          `${field}.amount`,
          `Invoice ${invoice.invoiceNumber} has only ${fmt(balance)} left to pay`,
        );
      }

      const paid = m(invoice.amountPaid).plus(allocation.amount);
      await tx
        .update(invoices)
        .set({
          amountPaid: store(paid),
          status: settlementStatus(m(invoice.totalAmount), paid, m(invoice.amountCredited)),
        })
        .where(eq(invoices.id, invoice.id));
      invoice.amountPaid = store(paid);
      await tx.insert(receiptAllocations).values({
        tenantId: receipt.tenantId,
        receiptId: receipt.id,
        invoiceId: invoice.id,
        allocatedAmount: allocation.amount,
        allocationDate,
        createdBy: currentUser().id,
      });
    }

    await tx
      .update(receipts)
      .set({ allocatedAmount: store(m(receipt.allocatedAmount).plus(total)) })
      .where(eq(receipts.id, receipt.id));
  }

  private async lockReceipt(tx: Tx, id: string): Promise<ReceiptRow> {
    const [row] = await tx
      .select()
      .from(receipts)
      .where(and(eq(receipts.tenantId, currentTenant().id), eq(receipts.id, id)))
      .for('update');
    if (!row) throw notFound();
    return row;
  }

  private async lockInvoices(tx: Tx, ids: string[]) {
    const rows = await tx
      .select()
      .from(invoices)
      .where(and(eq(invoices.tenantId, currentTenant().id), inArray(invoices.id, ids)))
      .orderBy(asc(invoices.id))
      .for('update');
    return new Map(rows.map((r) => [r.id, r]));
  }
}

function toView(
  row: ReceiptRow,
  customer: { id: string; code: string; name: string },
): ReceiptView {
  const { tenantId: _t, ...rest } = row;
  return { ...rest, customer };
}
