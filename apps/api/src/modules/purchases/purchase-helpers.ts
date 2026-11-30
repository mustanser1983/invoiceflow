import { BadRequestException } from '@nestjs/common';
import { and, eq, inArray } from 'drizzle-orm';
import {
  expenseCategories,
  suppliers,
  taxTransactionLines,
} from '../../infrastructure/db/schema/index.js';
import type { Tx } from '../../infrastructure/db/transaction-manager.js';
import { m, store } from '../../common/money.js';
import type { LineRow, LineTaxMeta } from '../sales/document-builder.js';

export const fieldError = (field: string, message: string) =>
  new BadRequestException({ code: 'VALIDATION_ERROR', message, details: [{ field, message }] });

export async function loadSupplier(tx: Tx, tenantId: string, supplierId: string) {
  const [supplier] = await tx
    .select()
    .from(suppliers)
    .where(and(eq(suppliers.tenantId, tenantId), eq(suppliers.id, supplierId)))
    .limit(1);
  if (!supplier) throw fieldError('supplierId', 'Supplier not found');
  return supplier;
}

export function assertActiveSupplier(supplier: { status: string }): void {
  if (supplier.status !== 'active') {
    throw fieldError('supplierId', 'This supplier is inactive. Reactivate them first.');
  }
}

/** Checks the given expense categories exist and are active for this tenant. */
export async function assertCategories(
  tx: Tx,
  tenantId: string,
  entries: { field: string; id: string }[],
): Promise<void> {
  if (entries.length === 0) return;
  const rows = await tx
    .select({ id: expenseCategories.id, status: expenseCategories.status })
    .from(expenseCategories)
    .where(
      and(
        eq(expenseCategories.tenantId, tenantId),
        inArray(
          expenseCategories.id,
          entries.map((e) => e.id),
        ),
      ),
    );
  const active = new Set(rows.filter((r) => r.status === 'active').map((r) => r.id));
  for (const e of entries) {
    if (!active.has(e.id)) throw fieldError(e.field, 'Choose one of your active categories');
  }
}

/**
 * Input-VAT rows for posted purchase lines (VAT-002, VAT-004). Recoverable VAT is what a
 * VAT-registered business can reclaim. Reverse charge: the business accounts for the VAT itself,
 * so it gets both an output and an input row of the self-assessed amount.
 */
export function inputTaxRows(
  tenantId: string,
  sourceType: 'purchase_bill' | 'expense',
  sourceId: string,
  transactionDate: string,
  lines: (Pick<
    LineRow,
    'taxCodeId' | 'taxTreatment' | 'taxableAmount' | 'taxRate' | 'taxAmount'
  > & {
    id?: string;
  })[],
  meta: LineTaxMeta[],
) {
  return lines.flatMap((l, i) => {
    const info = meta[i]!;
    const reverse = l.taxTreatment === 'reverse_charge';
    const tax = reverse ? info.selfAssessedTax : l.taxAmount;
    const base = {
      tenantId,
      sourceType,
      sourceId,
      sourceLineId: l.id ?? null,
      transactionDate,
      taxCodeId: l.taxCodeId,
      taxTreatment: l.taxTreatment,
      taxableAmount: l.taxableAmount,
      taxRate: l.taxRate,
    };
    const input = {
      ...base,
      direction: 'input' as const,
      taxAmount: tax,
      recoverableAmount: info.isRecoverable ? tax : '0',
    };
    return reverse
      ? [input, { ...base, direction: 'output' as const, taxAmount: tax, recoverableAmount: '0' }]
      : [input];
  });
}

/** Negated copies of a document's posted VAT rows, for void/cancel. */
export async function reverseTaxRows(
  tx: Tx,
  tenantId: string,
  sourceType: 'purchase_bill' | 'expense',
  sourceId: string,
): Promise<void> {
  const posted = await tx
    .select()
    .from(taxTransactionLines)
    .where(
      and(
        eq(taxTransactionLines.tenantId, tenantId),
        eq(taxTransactionLines.sourceType, sourceType),
        eq(taxTransactionLines.sourceId, sourceId),
        eq(taxTransactionLines.isReversal, false),
      ),
    );
  if (posted.length === 0) return;
  await tx.insert(taxTransactionLines).values(
    posted.map(({ id: _id, createdAt: _c, ...l }) => ({
      ...l,
      taxableAmount: store(m(l.taxableAmount).negated()),
      taxAmount: store(m(l.taxAmount).negated()),
      recoverableAmount: store(m(l.recoverableAmount).negated()),
      isReversal: true,
    })),
  );
}
