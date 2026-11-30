import {
  BadRequestException,
  ConflictException,
  Injectable,
  InternalServerErrorException,
} from '@nestjs/common';
import { and, asc, eq, inArray, isNull, lte, ne, sql } from 'drizzle-orm';
import { randomUUID } from 'node:crypto';
import {
  invoiceItems,
  invoices,
  receipts,
  taxCodes,
  tenants,
} from '../../infrastructure/db/schema/index.js';
import { ctx, currentTenant, currentUser } from '../../common/context/request-context.js';
import { fmt, m, sum, type MoneyValue } from '../../common/money.js';
import { AuditService } from '../audit/audit.service.js';
import { loadCustomer, loadTenantSalesContext } from '../sales/document-builder.js';
import { todayIn } from '../sales/dates.js';
import { InvoicesService, type InvoiceView } from '../sales/invoices.service.js';
import type { OpeningBalanceInput, OutstandingQuery, StatementQuery } from './receivables.dto.js';

/** RPT-102 ageing buckets, by days past the due date. */
export const AGEING_BUCKETS = [
  'current',
  'days1to30',
  'days31to60',
  'days61to90',
  'days90plus',
] as const;
export type AgeingBucket = (typeof AGEING_BUCKETS)[number];

export function ageingBucket(daysOverdue: number): AgeingBucket {
  if (daysOverdue <= 0) return 'current';
  if (daysOverdue <= 30) return 'days1to30';
  if (daysOverdue <= 60) return 'days31to60';
  if (daysOverdue <= 90) return 'days61to90';
  return 'days90plus';
}

function daysBetween(fromIso: string, toIso: string): number {
  return Math.round(
    (Date.parse(`${toIso}T00:00:00Z`) - Date.parse(`${fromIso}T00:00:00Z`)) / 86_400_000,
  );
}

/** Invoices that count towards what a customer owes: issued and not cancelled. */
const COUNTED: ('issued' | 'partially_paid' | 'paid')[] = ['issued', 'partially_paid', 'paid'];

export interface OutstandingView {
  customer: { id: string; code: string; name: string };
  asOf: string;
  invoices: {
    id: string;
    invoiceNumber: string | null;
    invoiceType: string;
    invoiceDate: string;
    dueDate: string;
    totalAmount: string;
    balanceDue: string;
    daysOverdue: number;
    bucket: AgeingBucket;
  }[];
  ageing: Record<AgeingBucket, string>;
  totalOutstanding: string;
  /** Receipt money not yet applied to invoices (advances, RCP-003). */
  unallocatedCredit: string;
  /** totalOutstanding − unallocatedCredit: what the customer owes overall. */
  balance: string;
}

export interface StatementEntry {
  date: string;
  type: 'invoice' | 'receipt';
  id: string;
  reference: string;
  description: string;
  debit: string;
  credit: string;
  balance: string;
}

export interface StatementView {
  customer: { id: string; code: string; name: string };
  from: string;
  to: string;
  openingBalance: string;
  entries: StatementEntry[];
  totalDebits: string;
  totalCredits: string;
  closingBalance: string;
}

/** Customer balances: CUS-003, CUS-005, CUS-006, RPT-004 (per customer), RPT-102. */
@Injectable()
export class ReceivablesService {
  constructor(
    private readonly audit: AuditService,
    private readonly invoices: InvoicesService,
  ) {}

  /**
   * CUS-003 (S3-4): what the customer owed before using Invoiceflow, recorded as an issued
   * opening-balance invoice so it ages and can be paid like any other. No VAT.
   */
  async createOpeningBalance(customerId: string, input: OpeningBalanceInput): Promise<InvoiceView> {
    const { tx } = ctx();
    const tenantId = currentTenant().id;
    const customer = await loadCustomer(tx, tenantId, customerId);
    const dueDate = input.dueDate ?? input.asOfDate;
    if (dueDate < input.asOfDate) {
      throw new BadRequestException({
        code: 'VALIDATION_ERROR',
        message: 'The due date cannot be before the opening balance date',
        details: [{ field: 'dueDate', message: 'Must be on or after asOfDate' }],
      });
    }

    const [existing] = await tx
      .select({ id: invoices.id })
      .from(invoices)
      .where(
        and(
          eq(invoices.tenantId, tenantId),
          eq(invoices.customerId, customerId),
          eq(invoices.invoiceType, 'opening_balance'),
          ne(invoices.status, 'cancelled'),
        ),
      )
      .limit(1);
    if (existing) {
      throw new ConflictException({
        code: 'DUPLICATE',
        message: 'This customer already has an opening balance',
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
    await tx.insert(invoices).values({
      id,
      tenantId,
      customerId,
      invoiceType: 'opening_balance',
      invoiceDate: input.asOfDate,
      dueDate,
      subtotal: amount,
      taxableTotal: amount,
      totalAmount: amount,
      notes: 'Opening balance',
      createdBy: currentUser().id,
    });
    await tx.insert(invoiceItems).values({
      tenantId,
      invoiceId: id,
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
    });
    // Issued directly: one per customer, so it is numbered after the customer, not from the
    // invoice sequence. No VAT lines: it isn't a supply made in Invoiceflow.
    await tx
      .update(invoices)
      .set({
        status: 'issued',
        invoiceNumber: `OB-${customer.code}`,
        customerSnapshot: {
          name: customer.name,
          code: customer.code,
          address: customer.address,
          taxRegistrationNumber: customer.taxRegistrationNumber,
        },
        issuedAt: sql`now()`,
        issuedBy: currentUser().id,
      })
      .where(eq(invoices.id, id));

    await this.audit.record({
      action: 'customer.opening_balance_set',
      entityType: 'customer',
      entityId: customerId,
      entityRef: `${customer.code} ${customer.name}`,
      after: { amount, asOfDate: input.asOfDate, invoiceId: id },
    });
    return this.invoices.get(id);
  }

  /** CUS-005: open invoices with ageing, plus unapplied receipts. */
  async outstanding(customerId: string, query: OutstandingQuery): Promise<OutstandingView> {
    const { tx } = ctx();
    const tenantId = currentTenant().id;
    const customer = await loadCustomer(tx, tenantId, customerId);
    const tenant = await loadTenantSalesContext(tx, tenantId);
    const asOf = query.asOf ?? todayIn(tenant.timezone);

    const open = await tx
      .select({
        id: invoices.id,
        invoiceNumber: invoices.invoiceNumber,
        invoiceType: invoices.invoiceType,
        invoiceDate: invoices.invoiceDate,
        dueDate: invoices.dueDate,
        totalAmount: invoices.totalAmount,
        balanceDue: invoices.balanceDue,
      })
      .from(invoices)
      .where(
        and(
          eq(invoices.tenantId, tenantId),
          eq(invoices.customerId, customerId),
          inArray(invoices.status, ['issued', 'partially_paid']),
          lte(invoices.invoiceDate, asOf),
        ),
      )
      .orderBy(asc(invoices.dueDate), asc(invoices.invoiceNumber));

    const ageing = Object.fromEntries(AGEING_BUCKETS.map((b) => [b, m(0)])) as Record<
      AgeingBucket,
      MoneyValue
    >;
    const rows = open.map((inv) => {
      const daysOverdue = Math.max(0, daysBetween(inv.dueDate, asOf));
      const bucket = ageingBucket(daysOverdue);
      ageing[bucket] = ageing[bucket].plus(inv.balanceDue ?? 0);
      return { ...inv, balanceDue: inv.balanceDue ?? '0', daysOverdue, bucket };
    });

    const [credit] = await tx
      .select({ total: sql<string>`coalesce(sum(${receipts.unallocatedAmount}), 0)::text` })
      .from(receipts)
      .where(
        and(
          eq(receipts.tenantId, tenantId),
          eq(receipts.customerId, customerId),
          eq(receipts.status, 'posted'),
        ),
      );

    const totalOutstanding = sum(rows.map((r) => r.balanceDue));
    const unallocated = m(credit?.total ?? '0');
    return {
      customer: { id: customer.id, code: customer.code, name: customer.name },
      asOf,
      invoices: rows,
      ageing: Object.fromEntries(AGEING_BUCKETS.map((b) => [b, fmt(ageing[b])])) as Record<
        AgeingBucket,
        string
      >,
      totalOutstanding: fmt(totalOutstanding),
      unallocatedCredit: fmt(unallocated),
      balance: fmt(totalOutstanding.minus(unallocated)),
    };
  }

  /**
   * CUS-006: invoices (debits) and receipts (credits) between two dates with a running balance.
   * Cancelled invoices and void receipts are left out, as if they never happened. The closing
   * balance at today equals the `balance` from outstanding().
   */
  async statement(customerId: string, query: StatementQuery): Promise<StatementView> {
    const { tx } = ctx();
    const tenantId = currentTenant().id;
    const customer = await loadCustomer(tx, tenantId, customerId);

    const invoiceRows = await tx
      .select({
        id: invoices.id,
        date: invoices.invoiceDate,
        reference: invoices.invoiceNumber,
        type: invoices.invoiceType,
        amount: invoices.totalAmount,
        createdAt: invoices.createdAt,
      })
      .from(invoices)
      .where(
        and(
          eq(invoices.tenantId, tenantId),
          eq(invoices.customerId, customerId),
          inArray(invoices.status, COUNTED),
          lte(invoices.invoiceDate, query.to),
        ),
      );
    const receiptRows = await tx
      .select({
        id: receipts.id,
        date: receipts.receiptDate,
        reference: receipts.receiptNumber,
        method: receipts.paymentMethod,
        amount: receipts.amount,
        createdAt: receipts.createdAt,
      })
      .from(receipts)
      .where(
        and(
          eq(receipts.tenantId, tenantId),
          eq(receipts.customerId, customerId),
          eq(receipts.status, 'posted'),
          lte(receipts.receiptDate, query.to),
        ),
      );

    const movements = [
      ...invoiceRows.map((r) => ({
        date: r.date,
        createdAt: r.createdAt,
        type: 'invoice' as const,
        id: r.id,
        reference: r.reference ?? '',
        description: r.type === 'opening_balance' ? 'Opening balance' : 'Invoice',
        signed: m(r.amount),
      })),
      ...receiptRows.map((r) => ({
        date: r.date,
        createdAt: r.createdAt,
        type: 'receipt' as const,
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
    let debits = m(0);
    let credits = m(0);
    const entries: StatementEntry[] = [];
    for (const x of movements.filter((mv) => mv.date >= query.from)) {
      balance = balance.plus(x.signed);
      if (x.signed.isNegative()) credits = credits.plus(x.signed.negated());
      else debits = debits.plus(x.signed);
      entries.push({
        date: x.date,
        type: x.type,
        id: x.id,
        reference: x.reference,
        description: x.description,
        debit: x.signed.isNegative() ? '0.00' : fmt(x.signed),
        credit: x.signed.isNegative() ? fmt(x.signed.negated()) : '0.00',
        balance: fmt(balance),
      });
    }

    return {
      customer: { id: customer.id, code: customer.code, name: customer.name },
      from: query.from,
      to: query.to,
      openingBalance: fmt(openingBalance),
      entries,
      totalDebits: fmt(debits),
      totalCredits: fmt(credits),
      closingBalance: fmt(balance),
    };
  }
}
