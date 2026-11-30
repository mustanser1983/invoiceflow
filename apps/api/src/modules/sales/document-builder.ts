import { BadRequestException } from '@nestjs/common';
import { and, eq, gte, inArray, isNull, lte, or } from 'drizzle-orm';
import { z } from 'zod';
import {
  customers,
  items,
  taxCodes,
  taxRates,
  tenants,
  tenantSettings,
  tenantTaxSettings,
  type TaxTreatment,
} from '../../infrastructure/db/schema/index.js';
import type { Tx } from '../../infrastructure/db/transaction-manager.js';
import { calculateDocument, CalculationError, type CalcResult } from '../calc/vat-calculator.js';
import { moneyString } from '../items/items.dto.js';

/** A quantity: positive, up to 4 decimals. */
export const quantityString = z
  .string()
  .trim()
  .regex(/^\d{1,11}(\.\d{1,4})?$/, 'Enter a quantity such as 1 or 2.5');

export const lineInputSchema = z
  .object({
    itemId: z.string().uuid().optional(),
    description: z.string().trim().min(1).max(500).optional(),
    quantity: quantityString,
    unitPrice: moneyString.optional(),
    discountAmount: moneyString.optional(),
    taxCodeId: z.string().uuid().optional(),
  })
  .strict();

export type LineInput = z.infer<typeof lineInputSchema>;

export const isoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Use the format YYYY-MM-DD');

/** Fields shared by quotation and invoice drafts. */
export const documentFields = {
  customerId: z.string().uuid('Choose a customer'),
  lines: z.array(lineInputSchema).min(1, 'Add at least one line').max(200),
  documentDiscount: moneyString.optional(),
  pricesIncludeTax: z.boolean().optional(),
  notes: z.string().trim().max(2000).nullable().optional(),
};

/** A line as stored on quotation_items / invoice_items (without the parent id). */
export interface LineRow {
  tenantId: string;
  lineNo: number;
  itemId: string | null;
  description: string;
  quantity: string;
  unitPrice: string;
  discountAmount: string;
  documentDiscountShare: string;
  taxCodeId: string;
  taxTreatment: TaxTreatment;
  taxRate: string;
  grossAmount: string;
  taxableAmount: string;
  taxAmount: string;
  lineTotal: string;
}

/** Per-line purchase facts, parallel to `lines` (VAT-002). */
export interface LineTaxMeta {
  isRecoverable: boolean;
  selfAssessedTax: string;
}

export type DocumentKind = 'sales' | 'purchases';

export interface BuiltDocument {
  calc: CalcResult;
  lines: LineRow[];
  meta: LineTaxMeta[];
  pricesIncludeTax: boolean;
  documentDiscount: string;
}

export interface TenantSalesContext {
  timezone: string;
  legalName: string;
  tradingName: string | null;
  address: Record<string, unknown>;
  isVatRegistered: boolean;
  taxRegistrationNumber: string | null;
  defaultSalesTaxCodeId: string | null;
  defaultPurchaseTaxCodeId: string | null;
  pricesIncludeTax: boolean;
  settings: Record<string, unknown>;
}

const fieldError = (field: string, message: string) =>
  new BadRequestException({
    code: 'VALIDATION_ERROR',
    message,
    details: [{ field, message }],
  });

export async function loadTenantSalesContext(
  tx: Tx,
  tenantId: string,
): Promise<TenantSalesContext> {
  const [row] = await tx
    .select({
      timezone: tenants.timezone,
      legalName: tenants.legalName,
      tradingName: tenants.tradingName,
      address: tenants.address,
      isVatRegistered: tenantTaxSettings.isVatRegistered,
      taxRegistrationNumber: tenantTaxSettings.taxRegistrationNumber,
      defaultSalesTaxCodeId: tenantTaxSettings.defaultSalesTaxCodeId,
      defaultPurchaseTaxCodeId: tenantTaxSettings.defaultPurchaseTaxCodeId,
      pricesIncludeTax: tenantTaxSettings.pricesIncludeTax,
    })
    .from(tenants)
    .innerJoin(tenantTaxSettings, eq(tenantTaxSettings.tenantId, tenants.id))
    .where(eq(tenants.id, tenantId))
    .limit(1);
  if (!row) throw new Error('Tenant or tax settings missing');
  const settings = await tx
    .select({ key: tenantSettings.settingKey, value: tenantSettings.settingValue })
    .from(tenantSettings)
    .where(eq(tenantSettings.tenantId, tenantId));
  return { ...row, settings: Object.fromEntries(settings.map((s) => [s.key, s.value])) };
}

export async function loadCustomer(tx: Tx, tenantId: string, customerId: string) {
  const [customer] = await tx
    .select()
    .from(customers)
    .where(and(eq(customers.tenantId, tenantId), eq(customers.id, customerId)))
    .limit(1);
  if (!customer) throw fieldError('customerId', 'Customer not found');
  return customer;
}

export function assertActiveCustomer(customer: { status: string }): void {
  if (customer.status !== 'active') {
    throw fieldError('customerId', 'This customer is inactive. Reactivate them first.');
  }
}

/**
 * Turns line input into stored line rows and totals (INV-002): fills blanks from the item and
 * tenant defaults, looks up the rate in force on `documentDate`, enforces VAT-registration
 * rules, then runs the calculator. The client's own totals are never used.
 *
 * For purchases: prices default to the item's purchase cost, the tenant's purchase tax code is
 * the fallback, sales-only codes are refused, and any code may be used whether or not the
 * business is registered (it just can't reclaim the VAT).
 */
export async function buildDocument(
  tx: Tx,
  tenantId: string,
  tenant: TenantSalesContext,
  documentDate: string,
  input: { lines: LineInput[]; documentDiscount?: string; pricesIncludeTax?: boolean },
  kind: DocumentKind = 'sales',
): Promise<BuiltDocument> {
  const purchase = kind === 'purchases';
  const itemIds = [...new Set(input.lines.flatMap((l) => (l.itemId ? [l.itemId] : [])))];
  const itemRows =
    itemIds.length === 0
      ? []
      : await tx
          .select()
          .from(items)
          .where(and(eq(items.tenantId, tenantId), inArray(items.id, itemIds)));
  const itemById = new Map(itemRows.map((i) => [i.id, i]));

  const resolved = input.lines.map((line, i) => {
    const item = line.itemId ? itemById.get(line.itemId) : undefined;
    if (line.itemId && !item) throw fieldError(`lines.${i}.itemId`, 'Product or service not found');
    const description = line.description ?? item?.name;
    if (!description) throw fieldError(`lines.${i}.description`, 'Enter a description');
    const unitPrice =
      line.unitPrice ?? (purchase ? item?.purchaseCost : item?.sellingPrice) ?? undefined;
    if (unitPrice === undefined) throw fieldError(`lines.${i}.unitPrice`, 'Enter a price');
    const taxCodeId =
      line.taxCodeId ??
      item?.defaultTaxCodeId ??
      (purchase ? tenant.defaultPurchaseTaxCodeId : tenant.defaultSalesTaxCodeId);
    if (!taxCodeId) throw fieldError(`lines.${i}.taxCodeId`, 'Choose a tax code');
    return { line, item, description, unitPrice, taxCodeId };
  });

  const codeIds = [...new Set(resolved.map((r) => r.taxCodeId))];
  const codes = await tx
    .select({
      id: taxCodes.id,
      code: taxCodes.code,
      treatment: taxCodes.taxTreatment,
      direction: taxCodes.direction,
      active: taxCodes.active,
      isRecoverable: taxCodes.isRecoverable,
      rate: taxRates.rate,
    })
    .from(taxCodes)
    .leftJoin(
      taxRates,
      and(
        eq(taxRates.taxCodeId, taxCodes.id),
        lte(taxRates.effectiveFrom, documentDate),
        or(isNull(taxRates.effectiveTo), gte(taxRates.effectiveTo, documentDate)),
      ),
    )
    .where(inArray(taxCodes.id, codeIds));
  const codeById = new Map(codes.map((c) => [c.id, c]));

  const calcLines = resolved.map((r, i) => {
    const code = codeById.get(r.taxCodeId);
    const field = `lines.${i}.taxCodeId`;
    if (!code || !code.active) throw fieldError(field, 'Choose one of your tax codes');
    if (!purchase && code.direction === 'purchases')
      throw fieldError(field, `${code.code} is for purchases only`);
    if (purchase && code.direction === 'sales')
      throw fieldError(field, `${code.code} is for sales only`);
    // VAT-005: a business that isn't VAT registered can't charge VAT.
    if (!purchase && !tenant.isVatRegistered && code.treatment !== 'out_of_scope') {
      throw fieldError(
        field,
        'Your business is not VAT registered, so sales must be out of scope for VAT',
      );
    }
    if (code.rate === null) {
      throw fieldError(field, `${code.code} has no rate in force on ${documentDate}`);
    }
    return {
      quantity: r.line.quantity,
      unitPrice: r.unitPrice,
      discountAmount: r.line.discountAmount,
      taxRate: code.rate,
      taxTreatment: code.treatment,
    };
  });

  const pricesIncludeTax = input.pricesIncludeTax ?? tenant.pricesIncludeTax;
  let calc: CalcResult;
  try {
    calc = calculateDocument({
      lines: calcLines,
      documentDiscount: input.documentDiscount,
      pricesIncludeTax,
    });
  } catch (err) {
    if (err instanceof CalculationError) throw fieldError(err.field, err.message);
    throw err;
  }

  const lines: LineRow[] = resolved.map((r, i) => {
    const c = calc.lines[i]!;
    return {
      tenantId,
      lineNo: i + 1,
      itemId: r.item?.id ?? null,
      description: r.description,
      quantity: r.line.quantity,
      unitPrice: r.unitPrice,
      discountAmount: c.lineDiscount,
      documentDiscountShare: c.documentDiscountShare,
      taxCodeId: r.taxCodeId,
      taxTreatment: calcLines[i]!.taxTreatment,
      taxRate: c.taxRate,
      grossAmount: c.gross,
      taxableAmount: c.taxableAmount,
      taxAmount: c.taxAmount,
      lineTotal: c.lineTotal,
    };
  });

  const meta: LineTaxMeta[] = resolved.map((r, i) => ({
    // Only a VAT-registered business can reclaim input VAT.
    isRecoverable: tenant.isVatRegistered && codeById.get(r.taxCodeId)!.isRecoverable,
    selfAssessedTax: calc.lines[i]!.selfAssessedTax,
  }));

  return {
    calc,
    lines,
    meta,
    pricesIncludeTax,
    documentDiscount: input.documentDiscount ?? '0',
  };
}

/** Header totals columns from a calculation. */
export function totalsOf(built: BuiltDocument) {
  return {
    pricesIncludeTax: built.pricesIncludeTax,
    documentDiscount: built.documentDiscount,
    subtotal: built.calc.subtotal,
    discountAmount: built.calc.discountAmount,
    taxableTotal: built.calc.taxableTotal,
    taxAmount: built.calc.taxAmount,
    totalAmount: built.calc.totalAmount,
  };
}

/** Turns stored lines back into line input, to recalculate a draft (e.g. at issue). */
export function storedLinesAsInput(
  rows: {
    itemId: string | null;
    description: string;
    quantity: string;
    unitPrice: string;
    discountAmount: string;
    taxCodeId: string;
  }[],
): LineInput[] {
  return rows.map((r) => ({
    ...(r.itemId ? { itemId: r.itemId } : {}),
    description: r.description,
    quantity: r.quantity,
    unitPrice: r.unitPrice,
    discountAmount: r.discountAmount,
    taxCodeId: r.taxCodeId,
  }));
}
