import { ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import { and, count, desc, eq, gte, ilike, lte, ne, or, sql, type SQL } from 'drizzle-orm';
import { randomUUID } from 'node:crypto';
import {
  purchaseBills,
  purchaseItems,
  suppliers,
  taxTransactionLines,
  type BillStatus,
} from '../../infrastructure/db/schema/index.js';
import type { Tx } from '../../infrastructure/db/transaction-manager.js';
import { ctx, currentTenant, currentUser } from '../../common/context/request-context.js';
import { fmt, store, sum } from '../../common/money.js';
import { likePattern, Paginated } from '../../common/pagination.js';
import { isUniqueViolation } from '../../common/pg-errors.js';
import { AuditService } from '../audit/audit.service.js';
import { allocateNumber } from '../numbering/numbering.js';
import { addDays, todayIn } from '../sales/dates.js';
import {
  buildDocument,
  loadTenantSalesContext,
  storedLinesAsInput,
  totalsOf,
  type BuiltDocument,
} from '../sales/document-builder.js';
import { assertVersion } from '../sales/versioning.js';
import {
  assertActiveSupplier,
  assertCategories,
  fieldError,
  inputTaxRows,
  loadSupplier,
  reverseTaxRows,
} from './purchase-helpers.js';
import type {
  BillLineInput,
  CreateBillInput,
  DuplicateBillQuery,
  ListBillsQuery,
  UpdateBillInput,
  VoidInput,
} from './purchases.dto.js';

type BillRow = typeof purchaseBills.$inferSelect;
type BillLineRow = typeof purchaseItems.$inferSelect;

export interface BillView extends Omit<BillRow, 'tenantId' | 'status'> {
  status: BillStatus | 'overdue';
  supplier: { id: string; code: string; name: string };
  lines?: Omit<BillLineRow, 'tenantId' | 'purchaseBillId'>[];
}

const notFound = () => new NotFoundException({ code: 'NOT_FOUND', message: 'Bill not found' });
const invalidState = (message: string) =>
  new ConflictException({ code: 'INVALID_STATE_TRANSITION', message });

function displayStatus(row: Pick<BillRow, 'status' | 'dueDate' | 'balanceDue'>, today: string) {
  const open = row.status === 'posted' || row.status === 'partially_paid';
  return open && row.dueDate < today && Number(row.balanceDue ?? 0) > 0 ? 'overdue' : row.status;
}

/** Purchase bills: PUR-001 – PUR-004 (attachments follow with document storage). */
@Injectable()
export class BillsService {
  constructor(private readonly audit: AuditService) {}

  async list(query: ListBillsQuery): Promise<Paginated<BillView>> {
    const { tx } = ctx();
    const tenantId = currentTenant().id;
    const today = todayIn((await loadTenantSalesContext(tx, tenantId)).timezone);
    const overdue = sql`(${purchaseBills.status} IN ('posted','partially_paid') AND ${purchaseBills.dueDate} < ${today} AND ${purchaseBills.balanceDue} > 0)`;

    const filters: SQL[] = [eq(purchaseBills.tenantId, tenantId)];
    if (query.status === 'overdue') filters.push(overdue);
    else if (query.status === 'posted' || query.status === 'partially_paid') {
      filters.push(eq(purchaseBills.status, query.status), sql`NOT ${overdue}`);
    } else if (query.status) filters.push(eq(purchaseBills.status, query.status));
    if (query.supplierId) filters.push(eq(purchaseBills.supplierId, query.supplierId));
    if (query.from) filters.push(gte(purchaseBills.billDate, query.from));
    if (query.to) filters.push(lte(purchaseBills.billDate, query.to));
    if (query.search) {
      const p = likePattern(query.search);
      filters.push(
        or(
          ilike(purchaseBills.internalReference, p),
          ilike(purchaseBills.supplierInvoiceNumber, p),
          ilike(suppliers.name, p),
        )!,
      );
    }
    const where = and(...filters);
    const [{ total } = { total: 0 }] = await tx
      .select({ total: count() })
      .from(purchaseBills)
      .innerJoin(suppliers, eq(suppliers.id, purchaseBills.supplierId))
      .where(where);
    const rows = await tx
      .select({
        bill: purchaseBills,
        supplier: { id: suppliers.id, code: suppliers.code, name: suppliers.name },
      })
      .from(purchaseBills)
      .innerJoin(suppliers, eq(suppliers.id, purchaseBills.supplierId))
      .where(where)
      .orderBy(desc(purchaseBills.billDate), desc(purchaseBills.createdAt))
      .limit(query.pageSize)
      .offset((query.page - 1) * query.pageSize);
    return Paginated.of(
      rows.map((r) => toView(r.bill, r.supplier, today)),
      total,
      query.page,
      query.pageSize,
    );
  }

  async get(id: string): Promise<BillView> {
    const { tx } = ctx();
    const tenantId = currentTenant().id;
    const [row] = await tx
      .select({
        bill: purchaseBills,
        supplier: { id: suppliers.id, code: suppliers.code, name: suppliers.name },
      })
      .from(purchaseBills)
      .innerJoin(suppliers, eq(suppliers.id, purchaseBills.supplierId))
      .where(and(eq(purchaseBills.tenantId, tenantId), eq(purchaseBills.id, id)))
      .limit(1);
    if (!row) throw notFound();
    const lines = await this.lines(tx, id);
    const today = todayIn((await loadTenantSalesContext(tx, tenantId)).timezone);
    return {
      ...toView(row.bill, row.supplier, today),
      lines: lines.map(({ tenantId: _t, purchaseBillId: _b, ...l }) => l),
    };
  }

  /** PUR-002: other bills from the same supplier with the same supplier invoice number. */
  async findDuplicates(query: DuplicateBillQuery) {
    return ctx()
      .tx.select({
        id: purchaseBills.id,
        internalReference: purchaseBills.internalReference,
        billDate: purchaseBills.billDate,
        status: purchaseBills.status,
        totalAmount: purchaseBills.totalAmount,
      })
      .from(purchaseBills)
      .where(
        and(
          eq(purchaseBills.tenantId, currentTenant().id),
          eq(purchaseBills.supplierId, query.supplierId),
          sql`lower(${purchaseBills.supplierInvoiceNumber}) = lower(${query.supplierInvoiceNumber})`,
          ne(purchaseBills.status, 'void'),
          query.excludeId ? ne(purchaseBills.id, query.excludeId) : undefined,
        ),
      );
  }

  async create(input: CreateBillInput): Promise<BillView> {
    const { tx } = ctx();
    const tenantId = currentTenant().id;
    const tenant = await loadTenantSalesContext(tx, tenantId);
    const supplier = await loadSupplier(tx, tenantId, input.supplierId);
    assertActiveSupplier(supplier);
    const billDate = input.billDate ?? todayIn(tenant.timezone);
    const dueDate = input.dueDate ?? addDays(billDate, supplier.paymentTermsDays);
    assertDue(billDate, dueDate);
    const built = await this.build(tx, tenantId, billDate, input.lines, input);

    const id = randomUUID();
    await tx.insert(purchaseBills).values({
      id,
      tenantId,
      supplierId: supplier.id,
      supplierInvoiceNumber: input.supplierInvoiceNumber ?? null,
      billDate,
      dueDate,
      ...totalsOf(built),
      notes: input.notes ?? null,
      createdBy: currentUser().id,
    });
    await tx.insert(purchaseItems).values(lineRows(built, input.lines, id));

    const created = await this.get(id);
    await this.audit.record({
      action: 'purchase_bill.draft_created',
      entityType: 'purchase_bill',
      entityId: id,
      after: { supplierId: supplier.id, totalAmount: created.totalAmount },
    });
    return created;
  }

  async update(id: string, expectedVersion: number, input: UpdateBillInput): Promise<BillView> {
    const { tx } = ctx();
    const tenantId = currentTenant().id;
    const current = await this.lockRow(tx, id);
    if (current.status !== 'draft')
      throw invalidState('Posted bills cannot be changed. Void it instead.');
    assertVersion(current.version, expectedVersion);

    const supplier = await loadSupplier(tx, tenantId, input.supplierId ?? current.supplierId);
    if (input.supplierId) assertActiveSupplier(supplier);
    const billDate = input.billDate ?? current.billDate;
    const dueDate =
      input.dueDate ??
      (input.billDate || input.supplierId
        ? addDays(billDate, supplier.paymentTermsDays)
        : current.dueDate);
    assertDue(billDate, dueDate);

    const lines: BillLineInput[] = input.lines ?? (await this.storedLines(tx, id));
    const built = await this.build(tx, tenantId, billDate, lines, {
      documentDiscount: input.documentDiscount ?? current.documentDiscount,
      pricesIncludeTax: input.pricesIncludeTax ?? current.pricesIncludeTax,
    });
    await tx.delete(purchaseItems).where(eq(purchaseItems.purchaseBillId, id));
    await tx.insert(purchaseItems).values(lineRows(built, lines, id));
    await tx
      .update(purchaseBills)
      .set({
        supplierId: supplier.id,
        billDate,
        dueDate,
        ...totalsOf(built),
        ...(input.supplierInvoiceNumber !== undefined && {
          supplierInvoiceNumber: input.supplierInvoiceNumber,
        }),
        ...(input.notes !== undefined && { notes: input.notes }),
        version: current.version + 1,
      })
      .where(eq(purchaseBills.id, id));

    const after = await this.get(id);
    await this.audit.record({
      action: 'purchase_bill.draft_updated',
      entityType: 'purchase_bill',
      entityId: id,
      before: { totalAmount: current.totalAmount, version: current.version },
      after: { totalAmount: after.totalAmount, version: after.version },
    });
    return after;
  }

  async deleteDraft(id: string): Promise<void> {
    const { tx } = ctx();
    const current = await this.lockRow(tx, id);
    if (current.status !== 'draft')
      throw invalidState('Only draft bills can be deleted; void it instead');
    await tx.delete(purchaseBills).where(eq(purchaseBills.id, id));
    await this.audit.record({
      action: 'purchase_bill.draft_deleted',
      entityType: 'purchase_bill',
      entityId: id,
    });
  }

  /**
   * Draft → posted: recalculates at the bill date's rates, takes the next BILL- number, writes
   * input VAT rows (recoverable or not) and fixes the bill. A supplier invoice number already
   * posted for the same supplier is refused (PUR-002).
   */
  async post(id: string): Promise<BillView> {
    const { tx } = ctx();
    const tenantId = currentTenant().id;
    const current = await this.lockRow(tx, id);
    if (current.status !== 'draft') throw invalidState(`This bill is already ${current.status}`);
    const supplier = await loadSupplier(tx, tenantId, current.supplierId);
    assertActiveSupplier(supplier);

    const lines = await this.storedLines(tx, id);
    const built = await this.build(tx, tenantId, current.billDate, lines, {
      documentDiscount: current.documentDiscount,
      pricesIncludeTax: current.pricesIncludeTax,
    });
    const lineIds = built.lines.map(() => randomUUID());
    await tx.delete(purchaseItems).where(eq(purchaseItems.purchaseBillId, id));
    await tx.insert(purchaseItems).values(lineRows(built, lines, id, lineIds));

    const taxRows = inputTaxRows(
      tenantId,
      'purchase_bill',
      id,
      current.billDate,
      built.lines.map((l, i) => ({ ...l, id: lineIds[i] })),
      built.meta,
    );
    if (taxRows.length > 0) await tx.insert(taxTransactionLines).values(taxRows);
    const recoverable = sum(
      taxRows.filter((r) => r.direction === 'input').map((r) => r.recoverableAmount),
    );

    const internalReference = await allocateNumber(tx, tenantId, 'purchase_bill');
    try {
      await tx
        .update(purchaseBills)
        .set({
          ...totalsOf(built),
          internalReference,
          recoverableTax: store(recoverable),
          status: 'posted',
          supplierSnapshot: {
            name: supplier.name,
            code: supplier.code,
            address: supplier.address,
            taxRegistrationNumber: supplier.taxRegistrationNumber,
          },
          postedAt: sql`now()`,
          postedBy: currentUser().id,
          version: current.version + 1,
        })
        .where(eq(purchaseBills.id, id));
    } catch (err) {
      if (isUniqueViolation(err, 'purchase_bills_supplier_invoice_key')) {
        throw new ConflictException({
          code: 'DUPLICATE',
          message: `Supplier invoice ${current.supplierInvoiceNumber} from ${supplier.name} is already recorded`,
          details: [
            { field: 'supplierInvoiceNumber', message: 'Already recorded for this supplier' },
          ],
        });
      }
      throw err;
    }

    const posted = await this.get(id);
    await this.audit.record({
      action: 'purchase_bill.posted',
      entityType: 'purchase_bill',
      entityId: id,
      entityRef: internalReference,
      after: {
        supplier: supplier.name,
        supplierInvoiceNumber: current.supplierInvoiceNumber,
        totalAmount: posted.totalAmount,
        taxAmount: posted.taxAmount,
        recoverableTax: fmt(recoverable),
      },
    });
    return posted;
  }

  /** A posted bill with nothing paid can be voided; its input VAT is reversed. */
  async void(id: string, input: VoidInput): Promise<BillView> {
    const { tx } = ctx();
    const tenantId = currentTenant().id;
    const current = await this.lockRow(tx, id);
    if (current.status === 'draft') throw invalidState('A draft can simply be deleted');
    if (current.status === 'void') throw invalidState('This bill is already void');
    if (Number(current.amountPaid) > 0) {
      throw invalidState('This bill has payments. Void the supplier payments first.');
    }
    await reverseTaxRows(tx, tenantId, 'purchase_bill', id);
    await tx
      .update(purchaseBills)
      .set({
        status: 'void',
        voidedAt: sql`now()`,
        voidedBy: currentUser().id,
        voidReason: input.reason,
        version: current.version + 1,
      })
      .where(eq(purchaseBills.id, id));
    await this.audit.record({
      action: 'purchase_bill.voided',
      entityType: 'purchase_bill',
      entityId: id,
      entityRef: current.internalReference ?? undefined,
      reason: input.reason,
      before: { status: current.status },
      after: { status: 'void' },
    });
    return this.get(id);
  }

  private async build(
    tx: Tx,
    tenantId: string,
    billDate: string,
    lines: BillLineInput[],
    opts: { documentDiscount?: string; pricesIncludeTax?: boolean },
  ): Promise<BuiltDocument> {
    await assertCategories(
      tx,
      tenantId,
      lines.flatMap((l, i) =>
        l.expenseCategoryId
          ? [{ field: `lines.${i}.expenseCategoryId`, id: l.expenseCategoryId }]
          : [],
      ),
    );
    const tenant = await loadTenantSalesContext(tx, tenantId);
    return buildDocument(tx, tenantId, tenant, billDate, { lines, ...opts }, 'purchases');
  }

  private async storedLines(tx: Tx, id: string): Promise<BillLineInput[]> {
    const rows = await this.lines(tx, id);
    const inputs = storedLinesAsInput(rows);
    return inputs.map((l, i) => ({
      ...l,
      ...(rows[i]!.expenseCategoryId ? { expenseCategoryId: rows[i]!.expenseCategoryId! } : {}),
    }));
  }

  private lines(tx: Tx, billId: string) {
    return tx
      .select()
      .from(purchaseItems)
      .where(eq(purchaseItems.purchaseBillId, billId))
      .orderBy(purchaseItems.lineNo);
  }

  private async lockRow(tx: Tx, id: string): Promise<BillRow> {
    const [row] = await tx
      .select()
      .from(purchaseBills)
      .where(and(eq(purchaseBills.tenantId, currentTenant().id), eq(purchaseBills.id, id)))
      .for('update');
    if (!row) throw notFound();
    return row;
  }
}

function lineRows(built: BuiltDocument, inputs: BillLineInput[], billId: string, ids?: string[]) {
  return built.lines.map((l, i) => ({
    ...l,
    ...(ids ? { id: ids[i] } : {}),
    purchaseBillId: billId,
    expenseCategoryId: inputs[i]?.expenseCategoryId ?? null,
    isRecoverable: built.meta[i]!.isRecoverable,
    selfAssessedTax: built.meta[i]!.selfAssessedTax,
  }));
}

function toView(
  row: BillRow,
  supplier: { id: string; code: string; name: string },
  today: string,
): BillView {
  const { tenantId: _t, status: _s, ...rest } = row;
  return { ...rest, status: displayStatus(row, today), supplier };
}

function assertDue(billDate: string, dueDate: string): void {
  if (dueDate < billDate)
    throw fieldError('dueDate', 'The due date cannot be before the bill date');
}
