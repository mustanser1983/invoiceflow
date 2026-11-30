import {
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
  purchaseBills,
  supplierPaymentAllocations,
  supplierPayments,
  suppliers,
  type BillStatus,
} from '../../infrastructure/db/schema/index.js';
import type { Tx } from '../../infrastructure/db/transaction-manager.js';
import { ctx, currentTenant, currentUser } from '../../common/context/request-context.js';
import { fmt, m, store, sum, type MoneyValue } from '../../common/money.js';
import { likePattern, Paginated } from '../../common/pagination.js';
import { AuditService } from '../audit/audit.service.js';
import { loadPostingAccount } from '../banking/banking.service.js';
import { allocateNumber } from '../numbering/numbering.js';
import { todayIn } from '../sales/dates.js';
import { loadTenantSalesContext } from '../sales/document-builder.js';
import { fieldError, loadSupplier } from './purchase-helpers.js';
import type {
  AllocatePaymentInput,
  BillAllocationInput,
  CreateSupplierPaymentInput,
  ListSupplierPaymentsQuery,
  VoidInput,
} from './purchases.dto.js';

type PaymentRow = typeof supplierPayments.$inferSelect;

export interface SupplierPaymentView extends Omit<PaymentRow, 'tenantId'> {
  supplier: { id: string; code: string; name: string };
  allocations?: {
    id: string;
    billId: string;
    internalReference: string | null;
    supplierInvoiceNumber: string | null;
    allocatedAmount: string;
    allocationDate: string;
    reversedAt: Date | null;
  }[];
}

const notFound = () =>
  new NotFoundException({ code: 'NOT_FOUND', message: 'Supplier payment not found' });
const exceeds = (field: string, message: string) =>
  new HttpException(
    { code: 'ALLOCATION_EXCEEDS_BALANCE', message, details: [{ field, message }] },
    HttpStatus.UNPROCESSABLE_ENTITY,
  );

export function billStatus(total: MoneyValue, paid: MoneyValue): BillStatus {
  if (paid.isZero()) return 'posted';
  return paid.greaterThanOrEqualTo(total) ? 'paid' : 'partially_paid';
}

/** Supplier payments: PUR-005, PUR-006 (the purchase-side mirror of receipts). */
@Injectable()
export class SupplierPaymentsService {
  constructor(private readonly audit: AuditService) {}

  async list(query: ListSupplierPaymentsQuery): Promise<Paginated<SupplierPaymentView>> {
    const { tx } = ctx();
    const filters: SQL[] = [eq(supplierPayments.tenantId, currentTenant().id)];
    if (query.status !== 'all') filters.push(eq(supplierPayments.status, query.status));
    if (query.supplierId) filters.push(eq(supplierPayments.supplierId, query.supplierId));
    if (query.from) filters.push(gte(supplierPayments.paymentDate, query.from));
    if (query.to) filters.push(lte(supplierPayments.paymentDate, query.to));
    if (query.search) {
      const p = likePattern(query.search);
      filters.push(
        or(
          ilike(supplierPayments.paymentNumber, p),
          ilike(supplierPayments.reference, p),
          ilike(suppliers.name, p),
        )!,
      );
    }
    const where = and(...filters);
    const [{ total } = { total: 0 }] = await tx
      .select({ total: count() })
      .from(supplierPayments)
      .innerJoin(suppliers, eq(suppliers.id, supplierPayments.supplierId))
      .where(where);
    const rows = await tx
      .select({
        payment: supplierPayments,
        supplier: { id: suppliers.id, code: suppliers.code, name: suppliers.name },
      })
      .from(supplierPayments)
      .innerJoin(suppliers, eq(suppliers.id, supplierPayments.supplierId))
      .where(where)
      .orderBy(desc(supplierPayments.paymentDate), desc(supplierPayments.createdAt))
      .limit(query.pageSize)
      .offset((query.page - 1) * query.pageSize);
    return Paginated.of(
      rows.map((r) => toView(r.payment, r.supplier)),
      total,
      query.page,
      query.pageSize,
    );
  }

  async get(id: string): Promise<SupplierPaymentView> {
    const { tx } = ctx();
    const [row] = await tx
      .select({
        payment: supplierPayments,
        supplier: { id: suppliers.id, code: suppliers.code, name: suppliers.name },
      })
      .from(supplierPayments)
      .innerJoin(suppliers, eq(suppliers.id, supplierPayments.supplierId))
      .where(and(eq(supplierPayments.tenantId, currentTenant().id), eq(supplierPayments.id, id)))
      .limit(1);
    if (!row) throw notFound();
    const allocations = await tx
      .select({
        id: supplierPaymentAllocations.id,
        billId: supplierPaymentAllocations.purchaseBillId,
        internalReference: purchaseBills.internalReference,
        supplierInvoiceNumber: purchaseBills.supplierInvoiceNumber,
        allocatedAmount: supplierPaymentAllocations.allocatedAmount,
        allocationDate: supplierPaymentAllocations.allocationDate,
        reversedAt: supplierPaymentAllocations.reversedAt,
      })
      .from(supplierPaymentAllocations)
      .innerJoin(purchaseBills, eq(purchaseBills.id, supplierPaymentAllocations.purchaseBillId))
      .where(eq(supplierPaymentAllocations.supplierPaymentId, id))
      .orderBy(asc(supplierPaymentAllocations.createdAt));
    return { ...toView(row.payment, row.supplier), allocations };
  }

  async create(input: CreateSupplierPaymentInput): Promise<SupplierPaymentView> {
    const { tx } = ctx();
    const tenantId = currentTenant().id;
    const tenant = await loadTenantSalesContext(tx, tenantId);
    const supplier = await loadSupplier(tx, tenantId, input.supplierId);
    const account = await loadPostingAccount(
      tx,
      tenantId,
      input.bankAccountId,
      input.paymentMethod,
    );
    const paymentDate = input.paymentDate ?? todayIn(tenant.timezone);

    const id = randomUUID();
    const paymentNumber = await allocateNumber(tx, tenantId, 'supplier_payment');
    await tx.insert(supplierPayments).values({
      id,
      tenantId,
      supplierId: supplier.id,
      paymentNumber,
      paymentDate,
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
      transactionDate: paymentDate,
      transactionType: 'supplier_payment',
      direction: -1,
      amount: input.amount,
      reference: input.reference ?? paymentNumber,
      description: `Payment ${paymentNumber} to ${supplier.name}`,
      sourceType: 'supplier_payment',
      sourceId: id,
      createdBy: currentUser().id,
    });
    if (input.allocations?.length) {
      await this.applyAllocations(
        tx,
        await this.lockPayment(tx, id),
        input.allocations,
        paymentDate,
      );
    }

    const created = await this.get(id);
    await this.audit.record({
      action: 'supplier_payment.created',
      entityType: 'supplier_payment',
      entityId: id,
      entityRef: paymentNumber,
      after: {
        supplier: supplier.name,
        amount: created.amount,
        account: account.accountName,
        allocations: (created.allocations ?? []).map((a) => ({
          bill: a.internalReference,
          amount: a.allocatedAmount,
        })),
      },
    });
    return created;
  }

  async allocate(id: string, input: AllocatePaymentInput): Promise<SupplierPaymentView> {
    const { tx } = ctx();
    const payment = await this.lockPayment(tx, id);
    if (payment.status !== 'posted') {
      throw new ConflictException({
        code: 'INVALID_STATE_TRANSITION',
        message: 'This payment is void',
      });
    }
    const tenant = await loadTenantSalesContext(tx, currentTenant().id);
    await this.applyAllocations(tx, payment, input.allocations, todayIn(tenant.timezone));
    await this.audit.record({
      action: 'supplier_payment.allocated',
      entityType: 'supplier_payment',
      entityId: id,
      entityRef: payment.paymentNumber,
      after: { allocations: input.allocations },
    });
    return this.get(id);
  }

  async void(id: string, input: VoidInput): Promise<SupplierPaymentView> {
    const { tx } = ctx();
    const tenantId = currentTenant().id;
    const payment = await this.lockPayment(tx, id);
    if (payment.status === 'void') {
      throw new ConflictException({
        code: 'INVALID_STATE_TRANSITION',
        message: 'This payment is already void',
      });
    }
    const active = await tx
      .select()
      .from(supplierPaymentAllocations)
      .where(
        and(
          eq(supplierPaymentAllocations.supplierPaymentId, id),
          isNull(supplierPaymentAllocations.reversedAt),
        ),
      );
    if (active.length > 0) {
      const bills = await this.lockBills(
        tx,
        active.map((a) => a.purchaseBillId),
      );
      for (const a of active) {
        const bill = bills.get(a.purchaseBillId)!;
        const paid = m(bill.amountPaid).minus(a.allocatedAmount);
        await tx
          .update(purchaseBills)
          .set({ amountPaid: store(paid), status: billStatus(m(bill.totalAmount), paid) })
          .where(eq(purchaseBills.id, bill.id));
        bill.amountPaid = store(paid);
      }
      await tx
        .update(supplierPaymentAllocations)
        .set({ reversedAt: sql`now()` })
        .where(
          and(
            eq(supplierPaymentAllocations.supplierPaymentId, id),
            isNull(supplierPaymentAllocations.reversedAt),
          ),
        );
    }

    const [original] = await tx
      .select({ id: bankTransactions.id })
      .from(bankTransactions)
      .where(
        and(
          eq(bankTransactions.tenantId, tenantId),
          eq(bankTransactions.sourceType, 'supplier_payment'),
          eq(bankTransactions.sourceId, id),
          eq(bankTransactions.transactionType, 'supplier_payment'),
        ),
      )
      .limit(1);
    const tenant = await loadTenantSalesContext(tx, tenantId);
    await tx.insert(bankTransactions).values({
      tenantId,
      bankAccountId: payment.bankAccountId,
      transactionDate: todayIn(tenant.timezone),
      transactionType: 'reversal',
      direction: 1,
      amount: payment.amount,
      reference: payment.paymentNumber,
      description: `Void of payment ${payment.paymentNumber}: ${input.reason}`,
      sourceType: 'supplier_payment',
      sourceId: id,
      reversesId: original?.id ?? null,
      createdBy: currentUser().id,
    });
    await tx
      .update(supplierPayments)
      .set({
        status: 'void',
        voidedAt: sql`now()`,
        voidedBy: currentUser().id,
        voidReason: input.reason,
      })
      .where(eq(supplierPayments.id, id));
    await this.audit.record({
      action: 'supplier_payment.voided',
      entityType: 'supplier_payment',
      entityId: id,
      entityRef: payment.paymentNumber,
      reason: input.reason,
      before: { status: 'posted' },
      after: { status: 'void' },
    });
    return this.get(id);
  }

  private async applyAllocations(
    tx: Tx,
    payment: PaymentRow,
    allocations: BillAllocationInput[],
    allocationDate: string,
  ) {
    const total = sum(allocations.map((a) => a.amount));
    const unallocated = m(payment.amount).minus(payment.allocatedAmount);
    if (total.greaterThan(unallocated)) {
      throw exceeds(
        'allocations',
        `You can allocate at most ${fmt(unallocated)} from this payment`,
      );
    }
    const bills = await this.lockBills(
      tx,
      allocations.map((a) => a.billId),
    );
    for (const [i, a] of allocations.entries()) {
      const bill = bills.get(a.billId);
      if (!bill || bill.supplierId !== payment.supplierId) {
        throw fieldError(`allocations.${i}.billId`, 'Bill not found for this supplier');
      }
      if (bill.status !== 'posted' && bill.status !== 'partially_paid') {
        throw new ConflictException({
          code: 'INVALID_STATE_TRANSITION',
          message:
            `Bill ${bill.internalReference ?? ''} is ${bill.status} and can’t take a payment`.replace(
              '  ',
              ' ',
            ),
        });
      }
      const balance = m(bill.totalAmount).minus(bill.amountPaid);
      if (m(a.amount).greaterThan(balance)) {
        throw exceeds(
          `allocations.${i}.amount`,
          `Bill ${bill.internalReference} has only ${fmt(balance)} left to pay`,
        );
      }
      const paid = m(bill.amountPaid).plus(a.amount);
      await tx
        .update(purchaseBills)
        .set({ amountPaid: store(paid), status: billStatus(m(bill.totalAmount), paid) })
        .where(eq(purchaseBills.id, bill.id));
      bill.amountPaid = store(paid);
      await tx.insert(supplierPaymentAllocations).values({
        tenantId: payment.tenantId,
        supplierPaymentId: payment.id,
        purchaseBillId: bill.id,
        allocatedAmount: a.amount,
        allocationDate,
        createdBy: currentUser().id,
      });
    }
    await tx
      .update(supplierPayments)
      .set({ allocatedAmount: store(m(payment.allocatedAmount).plus(total)) })
      .where(eq(supplierPayments.id, payment.id));
  }

  private async lockPayment(tx: Tx, id: string): Promise<PaymentRow> {
    const [row] = await tx
      .select()
      .from(supplierPayments)
      .where(and(eq(supplierPayments.tenantId, currentTenant().id), eq(supplierPayments.id, id)))
      .for('update');
    if (!row) throw notFound();
    return row;
  }

  private async lockBills(tx: Tx, ids: string[]) {
    const rows = await tx
      .select()
      .from(purchaseBills)
      .where(and(eq(purchaseBills.tenantId, currentTenant().id), inArray(purchaseBills.id, ids)))
      .orderBy(asc(purchaseBills.id))
      .for('update');
    return new Map(rows.map((r) => [r.id, r]));
  }
}

function toView(
  row: PaymentRow,
  supplier: { id: string; code: string; name: string },
): SupplierPaymentView {
  const { tenantId: _t, ...rest } = row;
  return { ...rest, supplier };
}
