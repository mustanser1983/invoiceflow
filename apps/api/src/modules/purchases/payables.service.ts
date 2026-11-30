import { ConflictException, Injectable, InternalServerErrorException } from '@nestjs/common';
import { and, asc, eq, inArray, isNull, lte, ne, sql } from 'drizzle-orm';
import { randomUUID } from 'node:crypto';
import {
  purchaseBills,
  purchaseItems,
  supplierPayments,
  taxCodes,
  tenants,
} from '../../infrastructure/db/schema/index.js';
import { ctx, currentTenant, currentUser } from '../../common/context/request-context.js';
import { fmt, m, sum, type MoneyValue } from '../../common/money.js';
import { AuditService } from '../audit/audit.service.js';
import {
  AGEING_BUCKETS,
  ageingBucket,
  type AgeingBucket,
  type StatementEntry,
} from '../receivables/receivables.service.js';
import type {
  OpeningBalanceInput,
  OutstandingQuery,
  StatementQuery,
} from '../receivables/receivables.dto.js';
import { todayIn } from '../sales/dates.js';
import { loadTenantSalesContext } from '../sales/document-builder.js';
import { BillsService, type BillView } from './bills.service.js';
import { fieldError, loadSupplier } from './purchase-helpers.js';

const COUNTED: ('posted' | 'partially_paid' | 'paid')[] = ['posted', 'partially_paid', 'paid'];

const daysBetween = (fromIso: string, toIso: string) =>
  Math.round((Date.parse(`${toIso}T00:00:00Z`) - Date.parse(`${fromIso}T00:00:00Z`)) / 86_400_000);

/** Supplier balances: SUP-003, SUP-005, SUP-006, RPT-007 (per supplier). Mirrors receivables. */
@Injectable()
export class PayablesService {
  constructor(
    private readonly audit: AuditService,
    private readonly bills: BillsService,
  ) {}

  /** SUP-003: what the business owed the supplier before Invoiceflow, as a posted bill. */
  async createOpeningBalance(supplierId: string, input: OpeningBalanceInput): Promise<BillView> {
    const { tx } = ctx();
    const tenantId = currentTenant().id;
    const supplier = await loadSupplier(tx, tenantId, supplierId);
    const dueDate = input.dueDate ?? input.asOfDate;
    if (dueDate < input.asOfDate) throw fieldError('dueDate', 'Must be on or after asOfDate');

    const [existing] = await tx
      .select({ id: purchaseBills.id })
      .from(purchaseBills)
      .where(
        and(
          eq(purchaseBills.tenantId, tenantId),
          eq(purchaseBills.supplierId, supplierId),
          eq(purchaseBills.billType, 'opening_balance'),
          ne(purchaseBills.status, 'void'),
        ),
      )
      .limit(1);
    if (existing) {
      throw new ConflictException({
        code: 'DUPLICATE',
        message: 'This supplier already has an opening balance',
      });
    }

    const [country] = await tx
      .select({ code: tenants.countryCode })
      .from(tenants)
      .where(eq(tenants.id, tenantId));
    const [os] = await tx
      .select({ id: taxCodes.id })
      .from(taxCodes)
      .where(
        and(
          isNull(taxCodes.tenantId),
          eq(taxCodes.countryCode, country!.code),
          eq(taxCodes.code, 'OS'),
        ),
      )
      .limit(1);
    if (!os) throw new InternalServerErrorException('Out-of-scope tax code is not seeded');

    const id = randomUUID();
    const amount = fmt(input.amount);
    await tx.insert(purchaseBills).values({
      id,
      tenantId,
      supplierId,
      billType: 'opening_balance',
      billDate: input.asOfDate,
      dueDate,
      subtotal: amount,
      taxableTotal: amount,
      totalAmount: amount,
      notes: 'Opening balance',
      createdBy: currentUser().id,
    });
    await tx.insert(purchaseItems).values({
      tenantId,
      purchaseBillId: id,
      lineNo: 1,
      description: `Opening balance as of ${input.asOfDate}`,
      quantity: '1',
      unitPrice: amount,
      taxCodeId: os.id,
      taxTreatment: 'out_of_scope',
      taxRate: '0',
      grossAmount: amount,
      taxableAmount: amount,
      taxAmount: '0',
      lineTotal: amount,
      isRecoverable: false,
    });
    await tx
      .update(purchaseBills)
      .set({
        status: 'posted',
        internalReference: `OB-${supplier.code}`,
        supplierSnapshot: {
          name: supplier.name,
          code: supplier.code,
          address: supplier.address,
          taxRegistrationNumber: supplier.taxRegistrationNumber,
        },
        postedAt: sql`now()`,
        postedBy: currentUser().id,
      })
      .where(eq(purchaseBills.id, id));

    await this.audit.record({
      action: 'supplier.opening_balance_set',
      entityType: 'supplier',
      entityId: supplierId,
      entityRef: `${supplier.code} ${supplier.name}`,
      after: { amount, asOfDate: input.asOfDate, billId: id },
    });
    return this.bills.get(id);
  }

  async outstanding(supplierId: string, query: OutstandingQuery) {
    const { tx } = ctx();
    const tenantId = currentTenant().id;
    const supplier = await loadSupplier(tx, tenantId, supplierId);
    const asOf = query.asOf ?? todayIn((await loadTenantSalesContext(tx, tenantId)).timezone);
    const open = await tx
      .select({
        id: purchaseBills.id,
        internalReference: purchaseBills.internalReference,
        supplierInvoiceNumber: purchaseBills.supplierInvoiceNumber,
        billType: purchaseBills.billType,
        billDate: purchaseBills.billDate,
        dueDate: purchaseBills.dueDate,
        totalAmount: purchaseBills.totalAmount,
        balanceDue: purchaseBills.balanceDue,
      })
      .from(purchaseBills)
      .where(
        and(
          eq(purchaseBills.tenantId, tenantId),
          eq(purchaseBills.supplierId, supplierId),
          inArray(purchaseBills.status, ['posted', 'partially_paid']),
          lte(purchaseBills.billDate, asOf),
        ),
      )
      .orderBy(asc(purchaseBills.dueDate));

    const ageing = Object.fromEntries(AGEING_BUCKETS.map((b) => [b, m(0)])) as Record<
      AgeingBucket,
      MoneyValue
    >;
    const bills = open.map((b) => {
      const daysOverdue = Math.max(0, daysBetween(b.dueDate, asOf));
      const bucket = ageingBucket(daysOverdue);
      ageing[bucket] = ageing[bucket].plus(b.balanceDue ?? 0);
      return { ...b, balanceDue: b.balanceDue ?? '0', daysOverdue, bucket };
    });
    const [credit] = await tx
      .select({ total: sql<string>`coalesce(sum(${supplierPayments.unallocatedAmount}), 0)::text` })
      .from(supplierPayments)
      .where(
        and(
          eq(supplierPayments.tenantId, tenantId),
          eq(supplierPayments.supplierId, supplierId),
          eq(supplierPayments.status, 'posted'),
        ),
      );
    const totalOutstanding = sum(bills.map((b) => b.balanceDue));
    const unallocated = m(credit?.total ?? '0');
    return {
      supplier: { id: supplier.id, code: supplier.code, name: supplier.name },
      asOf,
      bills,
      ageing: Object.fromEntries(AGEING_BUCKETS.map((b) => [b, fmt(ageing[b])])) as Record<
        AgeingBucket,
        string
      >,
      totalOutstanding: fmt(totalOutstanding),
      /** Payments not yet applied to bills (advances to the supplier). */
      unallocatedPayments: fmt(unallocated),
      balance: fmt(totalOutstanding.minus(unallocated)),
    };
  }

  /** SUP-006: bills (credit: we owe more) and payments (debit) with a running balance owed. */
  async statement(supplierId: string, query: StatementQuery) {
    const { tx } = ctx();
    const tenantId = currentTenant().id;
    const supplier = await loadSupplier(tx, tenantId, supplierId);
    const billRows = await tx
      .select({
        id: purchaseBills.id,
        date: purchaseBills.billDate,
        reference: purchaseBills.internalReference,
        supplierRef: purchaseBills.supplierInvoiceNumber,
        type: purchaseBills.billType,
        amount: purchaseBills.totalAmount,
        createdAt: purchaseBills.createdAt,
      })
      .from(purchaseBills)
      .where(
        and(
          eq(purchaseBills.tenantId, tenantId),
          eq(purchaseBills.supplierId, supplierId),
          inArray(purchaseBills.status, COUNTED),
          lte(purchaseBills.billDate, query.to),
        ),
      );
    const paymentRows = await tx
      .select({
        id: supplierPayments.id,
        date: supplierPayments.paymentDate,
        reference: supplierPayments.paymentNumber,
        method: supplierPayments.paymentMethod,
        amount: supplierPayments.amount,
        createdAt: supplierPayments.createdAt,
      })
      .from(supplierPayments)
      .where(
        and(
          eq(supplierPayments.tenantId, tenantId),
          eq(supplierPayments.supplierId, supplierId),
          eq(supplierPayments.status, 'posted'),
          lte(supplierPayments.paymentDate, query.to),
        ),
      );

    const movements = [
      ...billRows.map((r) => ({
        date: r.date,
        createdAt: r.createdAt,
        type: 'bill' as const,
        id: r.id,
        reference: r.reference ?? '',
        description:
          r.type === 'opening_balance'
            ? 'Opening balance'
            : `Bill${r.supplierRef ? ` (${r.supplierRef})` : ''}`,
        signed: m(r.amount),
      })),
      ...paymentRows.map((r) => ({
        date: r.date,
        createdAt: r.createdAt,
        type: 'payment' as const,
        id: r.id,
        reference: r.reference,
        description: `Payment (${r.method.replace('_', ' ')})`,
        signed: m(r.amount).negated(),
      })),
    ].sort((a, b) =>
      a.date === b.date ? a.createdAt.getTime() - b.createdAt.getTime() : a.date < b.date ? -1 : 1,
    );

    let balance = sum(movements.filter((x) => x.date < query.from).map((x) => x.signed));
    const openingBalance = balance;
    let billed = m(0);
    let paid = m(0);
    const entries: (Omit<StatementEntry, 'type' | 'debit' | 'credit'> & {
      type: 'bill' | 'payment';
      billed: string;
      paid: string;
    })[] = [];
    for (const x of movements.filter((mv) => mv.date >= query.from)) {
      balance = balance.plus(x.signed);
      if (x.signed.isNegative()) paid = paid.plus(x.signed.negated());
      else billed = billed.plus(x.signed);
      entries.push({
        date: x.date,
        type: x.type,
        id: x.id,
        reference: x.reference,
        description: x.description,
        billed: x.signed.isNegative() ? '0.00' : fmt(x.signed),
        paid: x.signed.isNegative() ? fmt(x.signed.negated()) : '0.00',
        balance: fmt(balance),
      });
    }
    return {
      supplier: { id: supplier.id, code: supplier.code, name: supplier.name },
      from: query.from,
      to: query.to,
      openingBalance: fmt(openingBalance),
      entries,
      totalBilled: fmt(billed),
      totalPaid: fmt(paid),
      closingBalance: fmt(balance),
    };
  }
}
