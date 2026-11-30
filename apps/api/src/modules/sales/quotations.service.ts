import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { and, asc, count, desc, eq, gte, ilike, lte, or, sql, type SQL } from 'drizzle-orm';
import { randomUUID } from 'node:crypto';
import {
  customers,
  quotationItems,
  quotations,
  type QuotationStatus,
} from '../../infrastructure/db/schema/index.js';
import type { Tx } from '../../infrastructure/db/transaction-manager.js';
import { ctx, currentTenant, currentUser } from '../../common/context/request-context.js';
import { likePattern, Paginated } from '../../common/pagination.js';
import { AuditService } from '../audit/audit.service.js';
import { allocateNumber } from '../numbering/numbering.js';
import { addDays, todayIn } from './dates.js';
import {
  assertActiveCustomer,
  buildDocument,
  loadCustomer,
  loadTenantSalesContext,
  storedLinesAsInput,
  totalsOf,
  type BuiltDocument,
} from './document-builder.js';
import { InvoicesService, type InvoiceView } from './invoices.service.js';
import type {
  ConvertQuotationInput,
  CreateQuotationInput,
  ListQuotationsQuery,
  UpdateQuotationInput,
} from './quotations.dto.js';
import { assertVersion } from './versioning.js';

type QuotationRow = typeof quotations.$inferSelect;
type QuotationLineRow = typeof quotationItems.$inferSelect;

export interface QuotationView extends Omit<QuotationRow, 'tenantId'> {
  customer: { id: string; code: string; name: string };
  lines?: Omit<QuotationLineRow, 'tenantId' | 'quotationId'>[];
}

const notFound = () => new NotFoundException({ code: 'NOT_FOUND', message: 'Quotation not found' });
const invalidState = (message: string) =>
  new ConflictException({ code: 'INVALID_STATE_TRANSITION', message });

/** A sent quotation past its expiry date is expired (QUO-006), even before the nightly job. */
function effectiveStatus(
  row: Pick<QuotationRow, 'status' | 'expiryDate'>,
  today: string,
): QuotationStatus {
  return row.status === 'sent' && row.expiryDate !== null && row.expiryDate < today
    ? 'expired'
    : row.status;
}

/** Quotations: QUO-001 – QUO-009. Quotations never affect balances or VAT (QUO-009). */
@Injectable()
export class QuotationsService {
  constructor(
    private readonly audit: AuditService,
    private readonly invoices: InvoicesService,
  ) {}

  async list(query: ListQuotationsQuery): Promise<Paginated<QuotationView>> {
    const { tx } = ctx();
    const tenantId = currentTenant().id;
    const today = todayIn((await loadTenantSalesContext(tx, tenantId)).timezone);
    const expired = sql`(${quotations.status} = 'sent' AND ${quotations.expiryDate} < ${today})`;

    const filters: SQL[] = [eq(quotations.tenantId, tenantId)];
    if (query.status === 'expired') filters.push(or(eq(quotations.status, 'expired'), expired)!);
    else if (query.status === 'sent')
      filters.push(eq(quotations.status, 'sent'), sql`NOT ${expired}`);
    else if (query.status) filters.push(eq(quotations.status, query.status));
    if (query.customerId) filters.push(eq(quotations.customerId, query.customerId));
    if (query.from) filters.push(gte(quotations.quotationDate, query.from));
    if (query.to) filters.push(lte(quotations.quotationDate, query.to));
    if (query.search) {
      const p = likePattern(query.search);
      filters.push(or(ilike(quotations.quotationNumber, p), ilike(customers.name, p))!);
    }
    const where = and(...filters);
    const column =
      query.sort.replace('-', '') === 'quotationNumber'
        ? quotations.quotationNumber
        : quotations.quotationDate;

    const [{ total } = { total: 0 }] = await tx
      .select({ total: count() })
      .from(quotations)
      .innerJoin(customers, eq(customers.id, quotations.customerId))
      .where(where);
    const rows = await tx
      .select({
        quotation: quotations,
        customer: { id: customers.id, code: customers.code, name: customers.name },
      })
      .from(quotations)
      .innerJoin(customers, eq(customers.id, quotations.customerId))
      .where(where)
      .orderBy(query.sort.startsWith('-') ? desc(column) : asc(column), desc(quotations.createdAt))
      .limit(query.pageSize)
      .offset((query.page - 1) * query.pageSize);
    return Paginated.of(
      rows.map((r) => toView(r.quotation, r.customer, today)),
      total,
      query.page,
      query.pageSize,
    );
  }

  async get(id: string): Promise<QuotationView> {
    const { tx } = ctx();
    const tenantId = currentTenant().id;
    const [row] = await tx
      .select({
        quotation: quotations,
        customer: { id: customers.id, code: customers.code, name: customers.name },
      })
      .from(quotations)
      .innerJoin(customers, eq(customers.id, quotations.customerId))
      .where(and(eq(quotations.tenantId, tenantId), eq(quotations.id, id)))
      .limit(1);
    if (!row) throw notFound();
    const lines = await this.lines(tx, id);
    const today = todayIn((await loadTenantSalesContext(tx, tenantId)).timezone);
    return {
      ...toView(row.quotation, row.customer, today),
      lines: lines.map(({ tenantId: _t, quotationId: _q, ...l }) => l),
    };
  }

  async calculate(input: CreateQuotationInput): Promise<BuiltDocument['calc']> {
    const { tx } = ctx();
    const tenantId = currentTenant().id;
    const tenant = await loadTenantSalesContext(tx, tenantId);
    await loadCustomer(tx, tenantId, input.customerId);
    return (
      await buildDocument(
        tx,
        tenantId,
        tenant,
        input.quotationDate ?? todayIn(tenant.timezone),
        input,
      )
    ).calc;
  }

  async create(input: CreateQuotationInput): Promise<QuotationView> {
    const { tx } = ctx();
    const tenantId = currentTenant().id;
    const tenant = await loadTenantSalesContext(tx, tenantId);
    const customer = await loadCustomer(tx, tenantId, input.customerId);
    assertActiveCustomer(customer);

    const quotationDate = input.quotationDate ?? todayIn(tenant.timezone);
    const validity = Number(tenant.settings['sales.quotation_validity_days'] ?? 30);
    const expiryDate =
      input.expiryDate !== undefined ? input.expiryDate : addDays(quotationDate, validity);
    assertExpiry(quotationDate, expiryDate);
    const defaultTerms = tenant.settings['sales.default_terms'];
    const built = await buildDocument(tx, tenantId, tenant, quotationDate, input);

    const id = randomUUID();
    await tx.insert(quotations).values({
      id,
      tenantId,
      customerId: customer.id,
      quotationDate,
      expiryDate,
      ...totalsOf(built),
      terms:
        input.terms !== undefined
          ? input.terms
          : typeof defaultTerms === 'string' && defaultTerms
            ? defaultTerms
            : null,
      notes: input.notes ?? null,
      createdBy: currentUser().id,
    });
    await tx.insert(quotationItems).values(built.lines.map((l) => ({ ...l, quotationId: id })));

    const created = await this.get(id);
    await this.audit.record({
      action: 'quotation.draft_created',
      entityType: 'quotation',
      entityId: id,
      after: { customerId: customer.id, totalAmount: created.totalAmount },
    });
    return created;
  }

  async update(
    id: string,
    expectedVersion: number,
    input: UpdateQuotationInput,
  ): Promise<QuotationView> {
    const { tx } = ctx();
    const tenantId = currentTenant().id;
    const current = await this.lockRow(tx, id);
    if (current.status !== 'draft') throw invalidState('Only draft quotations can be edited');
    assertVersion(current.version, expectedVersion);

    const tenant = await loadTenantSalesContext(tx, tenantId);
    const customer = await loadCustomer(tx, tenantId, input.customerId ?? current.customerId);
    if (input.customerId) assertActiveCustomer(customer);
    const quotationDate = input.quotationDate ?? current.quotationDate;
    const expiryDate = input.expiryDate !== undefined ? input.expiryDate : current.expiryDate;
    assertExpiry(quotationDate, expiryDate);

    const built = await buildDocument(tx, tenantId, tenant, quotationDate, {
      lines: input.lines ?? storedLinesAsInput(await this.lines(tx, id)),
      documentDiscount: input.documentDiscount ?? current.documentDiscount,
      pricesIncludeTax: input.pricesIncludeTax ?? current.pricesIncludeTax,
    });
    await tx.delete(quotationItems).where(eq(quotationItems.quotationId, id));
    await tx.insert(quotationItems).values(built.lines.map((l) => ({ ...l, quotationId: id })));
    await tx
      .update(quotations)
      .set({
        customerId: customer.id,
        quotationDate,
        expiryDate,
        ...totalsOf(built),
        ...(input.terms !== undefined && { terms: input.terms }),
        ...(input.notes !== undefined && { notes: input.notes }),
        version: current.version + 1,
      })
      .where(eq(quotations.id, id));

    const after = await this.get(id);
    await this.audit.record({
      action: 'quotation.draft_updated',
      entityType: 'quotation',
      entityId: id,
      before: { totalAmount: current.totalAmount, version: current.version },
      after: { totalAmount: after.totalAmount, version: after.version },
    });
    return after;
  }

  async deleteDraft(id: string): Promise<void> {
    const { tx } = ctx();
    const current = await this.lockRow(tx, id);
    if (current.status !== 'draft') throw invalidState('Only draft quotations can be deleted');
    await tx.delete(quotations).where(eq(quotations.id, id));
    await this.audit.record({
      action: 'quotation.draft_deleted',
      entityType: 'quotation',
      entityId: id,
    });
  }

  /** Draft → sent. Recalculates, takes the next number and fixes the quotation's contents. */
  async send(id: string): Promise<QuotationView> {
    const { tx } = ctx();
    const tenantId = currentTenant().id;
    const current = await this.lockRow(tx, id);
    if (current.status !== 'draft')
      throw invalidState(`This quotation is already ${current.status}`);
    const tenant = await loadTenantSalesContext(tx, tenantId);
    assertActiveCustomer(await loadCustomer(tx, tenantId, current.customerId));
    if (current.expiryDate && current.expiryDate < todayIn(tenant.timezone)) {
      throw new BadRequestException({
        code: 'VALIDATION_ERROR',
        message: 'The expiry date has passed. Change it before sending.',
        details: [{ field: 'expiryDate', message: 'Must be today or later' }],
      });
    }

    const built = await buildDocument(tx, tenantId, tenant, current.quotationDate, {
      lines: storedLinesAsInput(await this.lines(tx, id)),
      documentDiscount: current.documentDiscount,
      pricesIncludeTax: current.pricesIncludeTax,
    });
    await tx.delete(quotationItems).where(eq(quotationItems.quotationId, id));
    await tx.insert(quotationItems).values(built.lines.map((l) => ({ ...l, quotationId: id })));
    const quotationNumber = await allocateNumber(tx, tenantId, 'quotation');
    await tx
      .update(quotations)
      .set({
        ...totalsOf(built),
        quotationNumber,
        status: 'sent',
        sentAt: sql`now()`,
        version: current.version + 1,
      })
      .where(eq(quotations.id, id));

    await this.audit.record({
      action: 'quotation.sent',
      entityType: 'quotation',
      entityId: id,
      entityRef: quotationNumber,
      after: { quotationNumber, totalAmount: built.calc.totalAmount },
    });
    return this.get(id);
  }

  async accept(id: string): Promise<QuotationView> {
    return this.decide(id, 'accepted');
  }

  async reject(id: string): Promise<QuotationView> {
    return this.decide(id, 'rejected');
  }

  /**
   * QUO-007/QUO-008: an accepted quotation becomes a draft invoice, once. The row lock plus the
   * unique (tenant_id, converted_invoice_id) and (tenant_id, quotation_id) constraints stop a
   * double conversion even from concurrent requests.
   */
  async convert(id: string, input: ConvertQuotationInput): Promise<InvoiceView> {
    const { tx } = ctx();
    const current = await this.lockRow(tx, id);
    if (current.status === 'converted') {
      throw new ConflictException({
        code: 'DUPLICATE',
        message: 'This quotation has already been converted to an invoice',
      });
    }
    if (current.status !== 'accepted') {
      throw invalidState('Only an accepted quotation can be converted to an invoice');
    }
    const lines = await this.lines(tx, id);
    const invoiceId = await this.invoices.createDraft({
      customerId: current.customerId,
      lines: storedLinesAsInput(lines),
      documentDiscount: current.documentDiscount,
      pricesIncludeTax: current.pricesIncludeTax,
      notes: current.notes,
      invoiceDate: input.invoiceDate,
      dueDate: input.dueDate,
      quotationId: id,
    });
    await tx
      .update(quotations)
      .set({ status: 'converted', convertedInvoiceId: invoiceId, version: current.version + 1 })
      .where(eq(quotations.id, id));

    await this.audit.record({
      action: 'quotation.converted',
      entityType: 'quotation',
      entityId: id,
      entityRef: current.quotationNumber ?? undefined,
      after: { invoiceId },
    });
    return this.invoices.get(invoiceId);
  }

  private async decide(id: string, to: 'accepted' | 'rejected'): Promise<QuotationView> {
    const { tx } = ctx();
    const current = await this.lockRow(tx, id);
    const today = todayIn((await loadTenantSalesContext(tx, currentTenant().id)).timezone);
    const status = effectiveStatus(current, today);
    // Expiry is derived from the date (a nightly job will persist it); nothing to save here,
    // and the refusal below would roll a save back anyway.
    if (status === 'expired') {
      throw new ConflictException({
        code: 'QUOTATION_EXPIRED',
        message: 'This quotation has expired. Create a new one for the customer.',
      });
    }
    if (status !== 'sent') throw invalidState(`Only a sent quotation can be ${to}`);

    await tx
      .update(quotations)
      .set({ status: to, version: current.version + 1 })
      .where(eq(quotations.id, id));
    await this.audit.record({
      action: `quotation.${to}`,
      entityType: 'quotation',
      entityId: id,
      entityRef: current.quotationNumber ?? undefined,
    });
    return this.get(id);
  }

  private async lockRow(tx: Tx, id: string): Promise<QuotationRow> {
    const [row] = await tx
      .select()
      .from(quotations)
      .where(and(eq(quotations.tenantId, currentTenant().id), eq(quotations.id, id)))
      .for('update');
    if (!row) throw notFound();
    return row;
  }

  private lines(tx: Tx, quotationId: string) {
    return tx
      .select()
      .from(quotationItems)
      .where(eq(quotationItems.quotationId, quotationId))
      .orderBy(quotationItems.lineNo);
  }
}

function toView(
  row: QuotationRow,
  customer: { id: string; code: string; name: string },
  today: string,
): QuotationView {
  const { tenantId: _t, ...rest } = row;
  return { ...rest, status: effectiveStatus(row, today), customer };
}

function assertExpiry(quotationDate: string, expiryDate: string | null): void {
  if (expiryDate !== null && expiryDate < quotationDate) {
    throw new BadRequestException({
      code: 'VALIDATION_ERROR',
      message: 'The expiry date cannot be before the quotation date',
      details: [{ field: 'expiryDate', message: 'Must be on or after the quotation date' }],
    });
  }
}
