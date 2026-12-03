import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { and, asc, count, desc, eq, gte, ilike, lte, or, sql, type SQL } from 'drizzle-orm';
import { randomUUID } from 'node:crypto';
import {
  customers,
  invoiceItems,
  invoices,
  taxTransactionLines,
  type InvoiceStatus,
  type PartySnapshot,
} from '../../infrastructure/db/schema/index.js';
import type { Tx } from '../../infrastructure/db/transaction-manager.js';
import { ctx, currentTenant, currentUser } from '../../common/context/request-context.js';
import { likePattern, Paginated } from '../../common/pagination.js';
import { AuditService } from '../audit/audit.service.js';
import { allocateNumber } from '../numbering/numbering.js';
import { assertWithinLimit } from '../subscriptions/subscriptions.js';
import { usage } from '../subscriptions/subscriptions.service.js';
import { addDays, todayIn } from './dates.js';
import {
  assertActiveCustomer,
  buildDocument,
  loadCustomer,
  loadTenantSalesContext,
  storedLinesAsInput,
  totalsOf,
  type BuiltDocument,
  type LineInput,
} from './document-builder.js';
import type {
  CancelInvoiceInput,
  CreateInvoiceInput,
  ListInvoicesQuery,
  UpdateInvoiceInput,
} from './invoices.dto.js';
import { assertVersion } from './versioning.js';

type InvoiceRow = typeof invoices.$inferSelect;
type InvoiceLineRow = typeof invoiceItems.$inferSelect;

export type InvoiceDisplayStatus = InvoiceStatus | 'overdue';

export interface InvoiceView extends Omit<InvoiceRow, 'tenantId' | 'status'> {
  status: InvoiceDisplayStatus;
  customer: { id: string; code: string; name: string };
  lines?: Omit<InvoiceLineRow, 'tenantId' | 'invoiceId'>[];
}

const notFound = () => new NotFoundException({ code: 'NOT_FOUND', message: 'Invoice not found' });

const invalidState = (message: string) =>
  new ConflictException({ code: 'INVALID_STATE_TRANSITION', message });

/** SQL for the derived "overdue" status (INV-011). */
function overdueSql(today: string): SQL<boolean> {
  return sql<boolean>`(${invoices.status} IN ('issued','partially_paid') AND ${invoices.dueDate} < ${today} AND ${invoices.balanceDue} > 0)`;
}

export function displayStatus(
  row: Pick<InvoiceRow, 'status' | 'dueDate' | 'balanceDue'>,
  today: string,
): InvoiceDisplayStatus {
  const open = row.status === 'issued' || row.status === 'partially_paid';
  return open && row.dueDate < today && Number(row.balanceDue ?? 0) > 0 ? 'overdue' : row.status;
}

/** Sales invoices: INV-001 – INV-007, INV-010, INV-011, INV-013. */
@Injectable()
export class InvoicesService {
  constructor(private readonly audit: AuditService) {}

  async list(query: ListInvoicesQuery): Promise<Paginated<InvoiceView>> {
    const { tx } = ctx();
    const tenantId = currentTenant().id;
    const tenant = await loadTenantSalesContext(tx, tenantId);
    const today = todayIn(tenant.timezone);

    const filters: SQL[] = [eq(invoices.tenantId, tenantId)];
    if (query.status === 'overdue') filters.push(overdueSql(today));
    else if (query.status === 'issued' || query.status === 'partially_paid') {
      filters.push(eq(invoices.status, query.status), sql`NOT ${overdueSql(today)}`);
    } else if (query.status) filters.push(eq(invoices.status, query.status));
    if (query.customerId) filters.push(eq(invoices.customerId, query.customerId));
    if (query.from) filters.push(gte(invoices.invoiceDate, query.from));
    if (query.to) filters.push(lte(invoices.invoiceDate, query.to));
    if (query.search) {
      const p = likePattern(query.search);
      filters.push(or(ilike(invoices.invoiceNumber, p), ilike(customers.name, p))!);
    }
    const where = and(...filters);

    const sortColumns = {
      invoiceDate: invoices.invoiceDate,
      dueDate: invoices.dueDate,
      invoiceNumber: invoices.invoiceNumber,
      totalAmount: invoices.totalAmount,
    } as const;
    const descending = query.sort.startsWith('-');
    const column = sortColumns[query.sort.replace('-', '') as keyof typeof sortColumns];

    const [{ total } = { total: 0 }] = await tx
      .select({ total: count() })
      .from(invoices)
      .innerJoin(customers, eq(customers.id, invoices.customerId))
      .where(where);
    const rows = await tx
      .select({
        invoice: invoices,
        customer: { id: customers.id, code: customers.code, name: customers.name },
      })
      .from(invoices)
      .innerJoin(customers, eq(customers.id, invoices.customerId))
      .where(where)
      .orderBy(descending ? desc(column) : asc(column), desc(invoices.createdAt))
      .limit(query.pageSize)
      .offset((query.page - 1) * query.pageSize);

    return Paginated.of(
      rows.map((r) => toView(r.invoice, r.customer, today)),
      total,
      query.page,
      query.pageSize,
    );
  }

  async get(id: string): Promise<InvoiceView> {
    const { tx } = ctx();
    const tenantId = currentTenant().id;
    const [row] = await tx
      .select({
        invoice: invoices,
        customer: { id: customers.id, code: customers.code, name: customers.name },
      })
      .from(invoices)
      .innerJoin(customers, eq(customers.id, invoices.customerId))
      .where(and(eq(invoices.tenantId, tenantId), eq(invoices.id, id)))
      .limit(1);
    if (!row) throw notFound();
    const lines = await tx
      .select()
      .from(invoiceItems)
      .where(eq(invoiceItems.invoiceId, id))
      .orderBy(invoiceItems.lineNo);
    const tenant = await loadTenantSalesContext(tx, tenantId);
    return {
      ...toView(row.invoice, row.customer, todayIn(tenant.timezone)),
      lines: lines.map(({ tenantId: _t, invoiceId: _i, ...l }) => l),
    };
  }

  /** Totals preview for the app while typing (POST /invoices/calculate). Nothing is saved. */
  async calculate(input: CreateInvoiceInput): Promise<BuiltDocument['calc']> {
    const { tx } = ctx();
    const tenantId = currentTenant().id;
    const tenant = await loadTenantSalesContext(tx, tenantId);
    await loadCustomer(tx, tenantId, input.customerId);
    const built = await buildDocument(
      tx,
      tenantId,
      tenant,
      input.invoiceDate ?? todayIn(tenant.timezone),
      input,
    );
    return built.calc;
  }

  async create(input: CreateInvoiceInput): Promise<InvoiceView> {
    const id = await this.createDraft(input);
    const created = await this.get(id);
    await this.audit.record({
      action: 'invoice.draft_created',
      entityType: 'invoice',
      entityId: id,
      after: { customerId: created.customer.id, totalAmount: created.totalAmount },
    });
    return created;
  }

  /**
   * Inserts a draft. Shared with quotation conversion, which passes `quotationId`.
   * Returns the new invoice id.
   */
  async createDraft(input: CreateInvoiceInput & { quotationId?: string }): Promise<string> {
    const { tx } = ctx();
    const tenantId = currentTenant().id;
    const tenant = await loadTenantSalesContext(tx, tenantId);
    const customer = await loadCustomer(tx, tenantId, input.customerId);
    assertActiveCustomer(customer);

    const invoiceDate = input.invoiceDate ?? todayIn(tenant.timezone);
    const dueDate = input.dueDate ?? addDays(invoiceDate, customer.paymentTermsDays);
    if (dueDate < invoiceDate) throw dueBeforeDate();
    const built = await buildDocument(tx, tenantId, tenant, invoiceDate, input);

    const id = randomUUID();
    await tx.insert(invoices).values({
      id,
      tenantId,
      customerId: customer.id,
      invoiceDate,
      dueDate,
      ...totalsOf(built),
      notes: input.notes ?? null,
      quotationId: input.quotationId ?? null,
      createdBy: currentUser().id,
    });
    await tx.insert(invoiceItems).values(built.lines.map((l) => ({ ...l, invoiceId: id })));
    return id;
  }

  /** INV-013: drafts are edited freely; lines, if given, replace all existing lines. */
  async update(
    id: string,
    expectedVersion: number,
    input: UpdateInvoiceInput,
  ): Promise<InvoiceView> {
    const { tx } = ctx();
    const tenantId = currentTenant().id;
    const current = await this.lockDraft(tx, id);
    assertVersion(current.version, expectedVersion);

    const tenant = await loadTenantSalesContext(tx, tenantId);
    const customer = await loadCustomer(tx, tenantId, input.customerId ?? current.customerId);
    if (input.customerId) assertActiveCustomer(customer);
    const invoiceDate = input.invoiceDate ?? current.invoiceDate;
    const dueDate =
      input.dueDate ??
      (input.invoiceDate || input.customerId
        ? addDays(invoiceDate, customer.paymentTermsDays)
        : current.dueDate);
    if (dueDate < invoiceDate) throw dueBeforeDate();

    const lineInput: LineInput[] = input.lines ?? storedLinesAsInput(await this.lines(tx, id));
    const built = await buildDocument(tx, tenantId, tenant, invoiceDate, {
      lines: lineInput,
      documentDiscount: input.documentDiscount ?? current.documentDiscount,
      pricesIncludeTax: input.pricesIncludeTax ?? current.pricesIncludeTax,
    });

    await tx.delete(invoiceItems).where(eq(invoiceItems.invoiceId, id));
    await tx.insert(invoiceItems).values(built.lines.map((l) => ({ ...l, invoiceId: id })));
    await tx
      .update(invoices)
      .set({
        customerId: customer.id,
        invoiceDate,
        dueDate,
        ...totalsOf(built),
        ...(input.notes !== undefined && { notes: input.notes }),
        version: current.version + 1,
      })
      .where(eq(invoices.id, id));

    const after = await this.get(id);
    await this.audit.record({
      action: 'invoice.draft_updated',
      entityType: 'invoice',
      entityId: id,
      before: { totalAmount: current.totalAmount, version: current.version },
      after: { totalAmount: after.totalAmount, version: after.version },
    });
    return after;
  }

  async deleteDraft(id: string): Promise<void> {
    const { tx } = ctx();
    await this.lockDraft(tx, id);
    await tx.delete(invoices).where(eq(invoices.id, id));
    await this.audit.record({
      action: 'invoice.draft_deleted',
      entityType: 'invoice',
      entityId: id,
    });
  }

  /**
   * POST /invoices/:id/issue (§8.6): recalculates on the server with the rates in force on the
   * invoice date, takes the next number, snapshots customer and seller, writes VAT lines, all in
   * the request transaction.
   */
  async issue(id: string): Promise<InvoiceView> {
    const { tx, user } = ctx();
    const tenantId = currentTenant().id;
    if (!user?.emailVerified) {
      throw new ForbiddenException({
        code: 'EMAIL_NOT_VERIFIED',
        message: 'Verify your email address before issuing invoices',
      });
    }

    const current = await this.lockRow(tx, id);
    if (current.status !== 'draft') throw invalidState(`This invoice is already ${current.status}`);

    const tenant = await loadTenantSalesContext(tx, tenantId);
    const customer = await loadCustomer(tx, tenantId, current.customerId);
    assertActiveCustomer(customer);
    const storedLines = await this.lines(tx, id);
    const built = await buildDocument(tx, tenantId, tenant, current.invoiceDate, {
      lines: storedLinesAsInput(storedLines),
      documentDiscount: current.documentDiscount,
      pricesIncludeTax: current.pricesIncludeTax,
    });

    // Replace lines with the freshly calculated snapshot (rates may have changed since drafting).
    await tx.delete(invoiceItems).where(eq(invoiceItems.invoiceId, id));
    const lineIds = built.lines.map(() => randomUUID());
    await tx
      .insert(invoiceItems)
      .values(built.lines.map((l, i) => ({ ...l, id: lineIds[i], invoiceId: id })));

    // S9-7: invoices issued this month count towards the plan's limit.
    const used = await usage(tx, tenantId, todayIn(tenant.timezone), tenant.timezone);
    await assertWithinLimit(
      tx,
      tenantId,
      todayIn(tenant.timezone),
      'max_invoices_month',
      used.invoicesThisMonth,
      'invoices a month',
    );

    const invoiceNumber = await allocateNumber(tx, tenantId, 'invoice');
    const customerSnapshot: PartySnapshot = {
      name: customer.name,
      code: customer.code,
      address: customer.address,
      taxRegistrationNumber: customer.taxRegistrationNumber,
      email: customer.email,
      phone: customer.phone,
    };
    const sellerSnapshot: PartySnapshot = {
      name: tenant.tradingName ?? tenant.legalName,
      address: { ...tenant.address, legalName: tenant.legalName },
      taxRegistrationNumber: tenant.isVatRegistered ? tenant.taxRegistrationNumber : null,
    };

    await tx.insert(taxTransactionLines).values(
      built.lines.map((l, i) => ({
        tenantId,
        sourceType: 'invoice' as const,
        sourceId: id,
        sourceLineId: lineIds[i],
        transactionDate: current.invoiceDate,
        direction: 'output' as const,
        taxCodeId: l.taxCodeId,
        taxTreatment: l.taxTreatment,
        taxableAmount: l.taxableAmount,
        taxRate: l.taxRate,
        taxAmount: l.taxAmount,
      })),
    );

    await tx
      .update(invoices)
      .set({
        ...totalsOf(built),
        invoiceNumber,
        status: 'issued',
        customerSnapshot,
        sellerSnapshot,
        isTaxInvoice: tenant.isVatRegistered,
        issuedAt: sql`now()`,
        issuedBy: currentUser().id,
        version: current.version + 1,
      })
      .where(eq(invoices.id, id));

    const issued = await this.get(id);
    await this.audit.record({
      action: 'invoice.issued',
      entityType: 'invoice',
      entityId: id,
      entityRef: invoiceNumber,
      after: {
        invoiceNumber,
        customer: customer.name,
        invoiceDate: issued.invoiceDate,
        totalAmount: issued.totalAmount,
        taxAmount: issued.taxAmount,
      },
    });
    return issued;
  }

  /**
   * INV-007: an issued invoice with nothing paid or credited can be cancelled with a reason.
   * The number is kept and its VAT lines are reversed.
   */
  async cancel(id: string, input: CancelInvoiceInput): Promise<InvoiceView> {
    const { tx } = ctx();
    const tenantId = currentTenant().id;
    const current = await this.lockRow(tx, id);
    if (current.status === 'draft') {
      throw invalidState('A draft can simply be deleted; only issued invoices are cancelled');
    }
    if (current.status === 'cancelled') throw invalidState('This invoice is already cancelled');
    if (Number(current.amountPaid) > 0 || Number(current.amountCredited) > 0) {
      throw invalidState(
        'This invoice has payments or credit notes. Use a credit note to correct it instead.',
      );
    }

    const posted = await tx
      .select()
      .from(taxTransactionLines)
      .where(
        and(
          eq(taxTransactionLines.tenantId, tenantId),
          eq(taxTransactionLines.sourceType, 'invoice'),
          eq(taxTransactionLines.sourceId, id),
          eq(taxTransactionLines.isReversal, false),
        ),
      );
    if (posted.length > 0) {
      await tx.insert(taxTransactionLines).values(
        posted.map(({ id: _id, createdAt: _c, ...l }) => ({
          ...l,
          taxableAmount: negate(l.taxableAmount),
          taxAmount: negate(l.taxAmount),
          recoverableAmount: negate(l.recoverableAmount),
          isReversal: true,
        })),
      );
    }

    await tx
      .update(invoices)
      .set({
        status: 'cancelled',
        cancelledAt: sql`now()`,
        cancelledBy: currentUser().id,
        cancelReason: input.reason,
        version: current.version + 1,
      })
      .where(eq(invoices.id, id));

    await this.audit.record({
      action: 'invoice.cancelled',
      entityType: 'invoice',
      entityId: id,
      entityRef: current.invoiceNumber ?? undefined,
      reason: input.reason,
      before: { status: current.status },
      after: { status: 'cancelled' },
    });
    return this.get(id);
  }

  private async lockRow(tx: Tx, id: string): Promise<InvoiceRow> {
    const [row] = await tx
      .select()
      .from(invoices)
      .where(and(eq(invoices.tenantId, currentTenant().id), eq(invoices.id, id)))
      .for('update');
    if (!row) throw notFound();
    return row;
  }

  private async lockDraft(tx: Tx, id: string): Promise<InvoiceRow> {
    const row = await this.lockRow(tx, id);
    if (row.status !== 'draft') {
      throw invalidState(
        'Issued invoices cannot be changed. Use a credit note or cancel it instead.',
      );
    }
    return row;
  }

  private lines(tx: Tx, invoiceId: string) {
    return tx
      .select()
      .from(invoiceItems)
      .where(eq(invoiceItems.invoiceId, invoiceId))
      .orderBy(invoiceItems.lineNo);
  }
}

function toView(
  row: InvoiceRow,
  customer: { id: string; code: string; name: string },
  today: string,
): InvoiceView {
  const { tenantId: _t, status: _s, ...rest } = row;
  return { ...rest, status: displayStatus(row, today), customer };
}

function negate(amount: string): string {
  return amount.startsWith('-')
    ? amount.slice(1)
    : amount === '0' || /^0(\.0+)?$/.test(amount)
      ? amount
      : `-${amount}`;
}

function dueBeforeDate() {
  return new BadRequestException({
    code: 'VALIDATION_ERROR',
    message: 'The due date cannot be before the invoice date',
    details: [{ field: 'dueDate', message: 'Must be on or after the invoice date' }],
  });
}
