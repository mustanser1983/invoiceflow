import { ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import { and, asc, count, desc, eq, gte, ilike, lte, or, sql, type SQL } from 'drizzle-orm';
import { randomUUID } from 'node:crypto';
import {
  bankAccounts,
  bankTransactions,
  expenseCategories,
  expenses,
  taxTransactionLines,
  type PaymentMethod,
} from '../../infrastructure/db/schema/index.js';
import type { Tx } from '../../infrastructure/db/transaction-manager.js';
import { ctx, currentTenant, currentUser } from '../../common/context/request-context.js';
import { likePattern, Paginated } from '../../common/pagination.js';
import { AuditService } from '../audit/audit.service.js';
import { loadPostingAccount } from '../banking/banking.service.js';
import { allocateNumber } from '../numbering/numbering.js';
import { todayIn } from '../sales/dates.js';
import { buildDocument, loadTenantSalesContext } from '../sales/document-builder.js';
import { assertVersion } from '../sales/versioning.js';
import {
  assertCategories,
  fieldError,
  inputTaxRows,
  loadSupplier,
  reverseTaxRows,
} from './purchase-helpers.js';
import type {
  CreateExpenseInput,
  ListExpensesQuery,
  UpdateExpenseInput,
  VoidInput,
} from './purchases.dto.js';

type ExpenseRow = typeof expenses.$inferSelect;

export interface ExpenseView extends Omit<ExpenseRow, 'tenantId'> {
  category: { id: string; name: string };
}

const notFound = () => new NotFoundException({ code: 'NOT_FOUND', message: 'Expense not found' });
const invalidState = (message: string) =>
  new ConflictException({ code: 'INVALID_STATE_TRANSITION', message });

/** The fields an expense needs once defaults are applied. */
interface ExpenseDraft {
  expenseDate: string;
  categoryId: string;
  supplierId: string | null;
  description: string | undefined;
  amount: string;
  amountIncludesTax: boolean;
  taxCodeId: string | undefined;
  paymentMethod: PaymentMethod | undefined;
  bankAccountId: string | undefined;
  reference: string | null;
}

/** Expenses: EXP-001 – EXP-006 (attachments follow with document storage). */
@Injectable()
export class ExpensesService {
  constructor(private readonly audit: AuditService) {}

  async list(query: ListExpensesQuery): Promise<Paginated<ExpenseView>> {
    const { tx } = ctx();
    const filters: SQL[] = [eq(expenses.tenantId, currentTenant().id)];
    if (query.status) filters.push(eq(expenses.status, query.status));
    if (query.categoryId) filters.push(eq(expenses.categoryId, query.categoryId));
    if (query.from) filters.push(gte(expenses.expenseDate, query.from));
    if (query.to) filters.push(lte(expenses.expenseDate, query.to));
    if (query.search) {
      const p = likePattern(query.search);
      filters.push(
        or(
          ilike(expenses.expenseNumber, p),
          ilike(expenses.description, p),
          ilike(expenses.reference, p),
        )!,
      );
    }
    const where = and(...filters);
    const [{ total } = { total: 0 }] = await tx
      .select({ total: count() })
      .from(expenses)
      .where(where);
    const rows = await tx
      .select({
        expense: expenses,
        category: { id: expenseCategories.id, name: expenseCategories.name },
      })
      .from(expenses)
      .innerJoin(expenseCategories, eq(expenseCategories.id, expenses.categoryId))
      .where(where)
      .orderBy(desc(expenses.expenseDate), desc(expenses.createdAt))
      .limit(query.pageSize)
      .offset((query.page - 1) * query.pageSize);
    return Paginated.of(
      rows.map((r) => toView(r.expense, r.category)),
      total,
      query.page,
      query.pageSize,
    );
  }

  async get(id: string): Promise<ExpenseView> {
    const [row] = await ctx()
      .tx.select({
        expense: expenses,
        category: { id: expenseCategories.id, name: expenseCategories.name },
      })
      .from(expenses)
      .innerJoin(expenseCategories, eq(expenseCategories.id, expenses.categoryId))
      .where(and(eq(expenses.tenantId, currentTenant().id), eq(expenses.id, id)))
      .limit(1);
    if (!row) throw notFound();
    return toView(row.expense, row.category);
  }

  async create(input: CreateExpenseInput): Promise<ExpenseView> {
    const { tx } = ctx();
    const tenantId = currentTenant().id;
    const tenant = await loadTenantSalesContext(tx, tenantId);
    const id = randomUUID();
    const { selfAssessedTax: _s, ...values } = await this.resolve(tx, tenantId, {
      expenseDate: input.expenseDate ?? todayIn(tenant.timezone),
      categoryId: input.categoryId,
      supplierId: input.supplierId ?? null,
      description: input.description,
      amount: input.amount,
      amountIncludesTax: input.amountIncludesTax ?? true,
      taxCodeId: input.taxCodeId,
      paymentMethod: input.paymentMethod,
      bankAccountId: input.bankAccountId,
      reference: input.reference ?? null,
    });
    await tx.insert(expenses).values({ id, tenantId, ...values, createdBy: currentUser().id });
    const created = await this.get(id);
    await this.audit.record({
      action: 'expense.draft_created',
      entityType: 'expense',
      entityId: id,
      after: { category: created.category.name, totalAmount: created.totalAmount },
    });
    return created;
  }

  /** EXP-005: create and post in one call. */
  async quick(input: CreateExpenseInput): Promise<ExpenseView> {
    const created = await this.create(input);
    return this.post(created.id);
  }

  async update(
    id: string,
    expectedVersion: number,
    input: UpdateExpenseInput,
  ): Promise<ExpenseView> {
    const { tx } = ctx();
    const current = await this.lockRow(tx, id);
    if (current.status !== 'draft')
      throw invalidState('Posted expenses cannot be changed. Void it instead.');
    assertVersion(current.version, expectedVersion);
    const accountChanged = input.bankAccountId !== undefined || input.paymentMethod !== undefined;
    const { selfAssessedTax: _s, ...values } = await this.resolve(tx, currentTenant().id, {
      expenseDate: input.expenseDate ?? current.expenseDate,
      categoryId: input.categoryId ?? current.categoryId,
      supplierId: input.supplierId !== undefined ? input.supplierId : current.supplierId,
      description: input.description ?? current.description,
      amount: input.amount ?? current.enteredAmount,
      amountIncludesTax: input.amountIncludesTax ?? current.amountIncludesTax,
      taxCodeId: input.taxCodeId ?? current.taxCodeId,
      paymentMethod: input.paymentMethod ?? (accountChanged ? undefined : current.paymentMethod),
      bankAccountId:
        input.bankAccountId ??
        (accountChanged && input.paymentMethod ? undefined : current.bankAccountId),
      reference: input.reference !== undefined ? input.reference : current.reference,
    });
    await tx
      .update(expenses)
      .set({ ...values, version: current.version + 1 })
      .where(eq(expenses.id, id));
    const after = await this.get(id);
    await this.audit.record({
      action: 'expense.draft_updated',
      entityType: 'expense',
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
      throw invalidState('Only draft expenses can be deleted; void it instead');
    await tx.delete(expenses).where(eq(expenses.id, id));
    await this.audit.record({
      action: 'expense.draft_deleted',
      entityType: 'expense',
      entityId: id,
    });
  }

  /** Draft → posted: recalculates, numbers it, takes the money out of the account, records VAT. */
  async post(id: string): Promise<ExpenseView> {
    const { tx } = ctx();
    const tenantId = currentTenant().id;
    const current = await this.lockRow(tx, id);
    if (current.status !== 'draft') throw invalidState(`This expense is already ${current.status}`);

    // Recalculate at the expense date's rate, with the same inputs.
    const values = await this.resolve(tx, tenantId, {
      expenseDate: current.expenseDate,
      categoryId: current.categoryId,
      supplierId: current.supplierId,
      description: current.description,
      amount: current.enteredAmount,
      amountIncludesTax: current.amountIncludesTax,
      taxCodeId: current.taxCodeId,
      paymentMethod: current.paymentMethod,
      bankAccountId: current.bankAccountId,
      reference: current.reference,
    });
    const expenseNumber = await allocateNumber(tx, tenantId, 'expense');

    await tx.insert(bankTransactions).values({
      tenantId,
      bankAccountId: values.bankAccountId,
      transactionDate: values.expenseDate,
      transactionType: 'expense',
      direction: -1,
      amount: values.totalAmount,
      reference: values.reference ?? expenseNumber,
      description: `Expense ${expenseNumber}: ${values.description}`,
      sourceType: 'expense',
      sourceId: id,
      createdBy: currentUser().id,
    });
    const taxRows = inputTaxRows(
      tenantId,
      'expense',
      id,
      values.expenseDate,
      [
        {
          taxCodeId: values.taxCodeId,
          taxTreatment: values.taxTreatment,
          taxableAmount: values.amount,
          taxRate: values.taxRate,
          taxAmount: values.taxAmount,
        },
      ],
      [{ isRecoverable: values.isRecoverable, selfAssessedTax: values.selfAssessedTax }],
    );
    if (taxRows.length > 0) await tx.insert(taxTransactionLines).values(taxRows);

    const { selfAssessedTax: _s, ...stored } = values;
    await tx
      .update(expenses)
      .set({
        ...stored,
        expenseNumber,
        status: 'posted',
        postedAt: sql`now()`,
        postedBy: currentUser().id,
        version: current.version + 1,
      })
      .where(eq(expenses.id, id));

    const posted = await this.get(id);
    await this.audit.record({
      action: 'expense.posted',
      entityType: 'expense',
      entityId: id,
      entityRef: expenseNumber,
      after: {
        category: posted.category.name,
        totalAmount: posted.totalAmount,
        taxAmount: posted.taxAmount,
      },
    });
    return posted;
  }

  async void(id: string, input: VoidInput): Promise<ExpenseView> {
    const { tx } = ctx();
    const tenantId = currentTenant().id;
    const current = await this.lockRow(tx, id);
    if (current.status === 'draft') throw invalidState('A draft can simply be deleted');
    if (current.status === 'void') throw invalidState('This expense is already void');

    const [original] = await tx
      .select({ id: bankTransactions.id })
      .from(bankTransactions)
      .where(
        and(
          eq(bankTransactions.tenantId, tenantId),
          eq(bankTransactions.sourceType, 'expense'),
          eq(bankTransactions.sourceId, id),
          eq(bankTransactions.transactionType, 'expense'),
        ),
      )
      .limit(1);
    const tenant = await loadTenantSalesContext(tx, tenantId);
    await tx.insert(bankTransactions).values({
      tenantId,
      bankAccountId: current.bankAccountId,
      transactionDate: todayIn(tenant.timezone),
      transactionType: 'reversal',
      direction: 1,
      amount: current.totalAmount,
      reference: current.expenseNumber,
      description: `Void of expense ${current.expenseNumber}: ${input.reason}`,
      sourceType: 'expense',
      sourceId: id,
      reversesId: original?.id ?? null,
      createdBy: currentUser().id,
    });
    await reverseTaxRows(tx, tenantId, 'expense', id);
    await tx
      .update(expenses)
      .set({
        status: 'void',
        voidedAt: sql`now()`,
        voidedBy: currentUser().id,
        voidReason: input.reason,
        version: current.version + 1,
      })
      .where(eq(expenses.id, id));
    await this.audit.record({
      action: 'expense.voided',
      entityType: 'expense',
      entityId: id,
      entityRef: current.expenseNumber ?? undefined,
      reason: input.reason,
      before: { status: 'posted' },
      after: { status: 'void' },
    });
    return this.get(id);
  }

  /**
   * Fills defaults and calculates: the account defaults to the business's cash account and the
   * method follows the account; the VAT code defaults to the tenant's purchase code; the
   * description defaults to the category name.
   */
  private async resolve(tx: Tx, tenantId: string, d: ExpenseDraft) {
    await assertCategories(tx, tenantId, [{ field: 'categoryId', id: d.categoryId }]);
    if (d.supplierId) await loadSupplier(tx, tenantId, d.supplierId);

    let accountId = d.bankAccountId;
    if (!accountId) {
      if (d.paymentMethod && d.paymentMethod !== 'cash') {
        throw fieldError('bankAccountId', 'Choose the bank account this was paid from');
      }
      const [cash] = await tx
        .select({ id: bankAccounts.id })
        .from(bankAccounts)
        .where(
          and(
            eq(bankAccounts.tenantId, tenantId),
            eq(bankAccounts.accountType, 'cash'),
            eq(bankAccounts.status, 'active'),
          ),
        )
        .orderBy(asc(bankAccounts.createdAt))
        .limit(1);
      if (!cash) throw fieldError('bankAccountId', 'Choose the account this was paid from');
      accountId = cash.id;
    }
    const [acct] = await tx
      .select({ type: bankAccounts.accountType })
      .from(bankAccounts)
      .where(and(eq(bankAccounts.tenantId, tenantId), eq(bankAccounts.id, accountId)))
      .limit(1);
    const method: PaymentMethod =
      d.paymentMethod ?? (acct?.type === 'cash' ? 'cash' : 'bank_transfer');
    const account = await loadPostingAccount(tx, tenantId, accountId, method);

    const [category] = await tx
      .select({ name: expenseCategories.name })
      .from(expenseCategories)
      .where(eq(expenseCategories.id, d.categoryId))
      .limit(1);
    const description = d.description ?? category!.name;

    const tenant = await loadTenantSalesContext(tx, tenantId);
    let built;
    try {
      built = await buildDocument(
        tx,
        tenantId,
        tenant,
        d.expenseDate,
        {
          lines: [
            {
              description,
              quantity: '1',
              unitPrice: d.amount,
              ...(d.taxCodeId ? { taxCodeId: d.taxCodeId } : {}),
            },
          ],
          pricesIncludeTax: d.amountIncludesTax,
        },
        'purchases',
      );
    } catch (err) {
      // Report line-level fields against the expense's own field names.
      const body = (
        err as { getResponse?: () => { details?: { field: string }[] } }
      ).getResponse?.();
      for (const detail of body?.details ?? []) {
        detail.field = detail.field
          .replace('lines.0.taxCodeId', 'taxCodeId')
          .replace('lines.0.unitPrice', 'amount');
      }
      throw err;
    }
    const line = built.lines[0]!;
    const meta = built.meta[0]!;
    return {
      expenseDate: d.expenseDate,
      categoryId: d.categoryId,
      supplierId: d.supplierId,
      description,
      enteredAmount: d.amount,
      amountIncludesTax: d.amountIncludesTax,
      amount: line.taxableAmount,
      taxCodeId: line.taxCodeId,
      taxTreatment: line.taxTreatment,
      taxRate: line.taxRate,
      taxAmount: line.taxAmount,
      isRecoverable: meta.isRecoverable,
      recoverableTax: meta.isRecoverable
        ? line.taxTreatment === 'reverse_charge'
          ? meta.selfAssessedTax
          : line.taxAmount
        : '0',
      totalAmount: line.lineTotal,
      paymentMethod: method,
      bankAccountId: account.id,
      reference: d.reference,
      selfAssessedTax: meta.selfAssessedTax,
    };
  }

  private async lockRow(tx: Tx, id: string): Promise<ExpenseRow> {
    const [row] = await tx
      .select()
      .from(expenses)
      .where(and(eq(expenses.tenantId, currentTenant().id), eq(expenses.id, id)))
      .for('update');
    if (!row) throw notFound();
    return row;
  }
}

function toView(row: ExpenseRow, category: { id: string; name: string }): ExpenseView {
  const { tenantId: _t, ...rest } = row;
  return { ...rest, category };
}
