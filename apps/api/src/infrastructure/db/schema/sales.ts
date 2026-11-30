import { sql } from 'drizzle-orm';
import {
  boolean,
  check,
  date,
  foreignKey,
  index,
  integer,
  jsonb,
  numeric,
  pgTable,
  smallint,
  text,
  timestamp,
  unique,
  uuid,
} from 'drizzle-orm/pg-core';
import { tenants, users } from './access.js';
import { customers, items } from './master-data.js';
import { taxCodes, type TaxTreatment } from './tax.js';

// Quotations, invoices and VAT lines (DATABASE_ERD.md §4.3–§4.5). Locking of non-draft
// documents, RLS and the quotation→invoice FK are in drizzle/0009_sales_rls_and_locks.sql.

export const money = (name: string) => numeric(name, { precision: 19, scale: 4 });
export const moneyDefault0 = (name: string) => money(name).notNull().default('0');

export const QUOTATION_STATUSES = [
  'draft',
  'sent',
  'accepted',
  'rejected',
  'expired',
  'converted',
] as const;
export type QuotationStatus = (typeof QUOTATION_STATUSES)[number];

/** Stored statuses. "overdue" is derived from the due date and balance (INV-011). */
export const INVOICE_STATUSES = ['draft', 'issued', 'partially_paid', 'paid', 'cancelled'] as const;
export type InvoiceStatus = (typeof INVOICE_STATUSES)[number];

export interface PartySnapshot {
  name: string;
  code?: string;
  address: Record<string, unknown>;
  taxRegistrationNumber: string | null;
  email?: string | null;
  phone?: string | null;
}

/** Header columns shared by quotations and invoices. */
export const documentTotals = {
  currencyCode: text('currency_code').notNull().default('AED'),
  pricesIncludeTax: boolean('prices_include_tax').notNull().default(false),
  documentDiscount: moneyDefault0('document_discount'),
  subtotal: moneyDefault0('subtotal'),
  discountAmount: moneyDefault0('discount_amount'),
  taxableTotal: moneyDefault0('taxable_total'),
  taxAmount: moneyDefault0('tax_amount'),
  totalAmount: moneyDefault0('total_amount'),
};

/** Line columns shared by quotation_items and invoice_items. Lines are snapshots (ITM-004). */
export function lineColumns() {
  return {
    id: uuid('id').primaryKey().defaultRandom(),
    tenantId: uuid('tenant_id')
      .notNull()
      .references(() => tenants.id),
    lineNo: smallint('line_no').notNull(),
    itemId: uuid('item_id'),
    description: text('description').notNull(),
    quantity: numeric('quantity', { precision: 19, scale: 4 }).notNull(),
    unitPrice: money('unit_price').notNull(),
    discountAmount: moneyDefault0('discount_amount'),
    documentDiscountShare: moneyDefault0('document_discount_share'),
    taxCodeId: uuid('tax_code_id')
      .notNull()
      .references(() => taxCodes.id),
    taxTreatment: text('tax_treatment').$type<TaxTreatment>().notNull(),
    taxRate: numeric('tax_rate', { precision: 7, scale: 4 }).notNull(),
    grossAmount: money('gross_amount').notNull(),
    taxableAmount: money('taxable_amount').notNull(),
    taxAmount: money('tax_amount').notNull(),
    lineTotal: money('line_total').notNull(),
  };
}

export const quotations = pgTable(
  'quotations',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    tenantId: uuid('tenant_id')
      .notNull()
      .references(() => tenants.id),
    customerId: uuid('customer_id').notNull(),
    /** Assigned when first sent. */
    quotationNumber: text('quotation_number'),
    quotationDate: date('quotation_date').notNull(),
    expiryDate: date('expiry_date'),
    ...documentTotals,
    terms: text('terms'),
    notes: text('notes'),
    status: text('status').$type<QuotationStatus>().notNull().default('draft'),
    convertedInvoiceId: uuid('converted_invoice_id'),
    sentAt: timestamp('sent_at', { withTimezone: true }),
    version: integer('version').notNull().default(1),
    createdBy: uuid('created_by')
      .notNull()
      .references(() => users.id),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    unique('quotations_tenant_id_id_key').on(t.tenantId, t.id),
    unique('quotations_tenant_number_key').on(t.tenantId, t.quotationNumber),
    // QUO-008: a quotation converts to at most one invoice, and an invoice comes from one quote.
    unique('quotations_tenant_converted_invoice_key').on(t.tenantId, t.convertedInvoiceId),
    foreignKey({
      name: 'quotations_customer_fk',
      columns: [t.tenantId, t.customerId],
      foreignColumns: [customers.tenantId, customers.id],
    }),
    index('quotations_tenant_customer_idx').on(t.tenantId, t.customerId, t.status),
    index('quotations_tenant_date_idx').on(t.tenantId, t.quotationDate),
    check(
      'quotations_status_chk',
      sql`${t.status} IN ('draft','sent','accepted','rejected','expired','converted')`,
    ),
    check(
      'quotations_converted_chk',
      sql`(${t.status} = 'converted') = (${t.convertedInvoiceId} IS NOT NULL)`,
    ),
    check('quotations_number_chk', sql`${t.status} = 'draft' OR ${t.quotationNumber} IS NOT NULL`),
    check(
      'quotations_expiry_chk',
      sql`${t.expiryDate} IS NULL OR ${t.expiryDate} >= ${t.quotationDate}`,
    ),
  ],
);

export const quotationItems = pgTable(
  'quotation_items',
  { ...lineColumns(), quotationId: uuid('quotation_id').notNull() },
  (t) => [
    foreignKey({
      name: 'quotation_items_quotation_fk',
      columns: [t.tenantId, t.quotationId],
      foreignColumns: [quotations.tenantId, quotations.id],
    }).onDelete('cascade'),
    foreignKey({
      name: 'quotation_items_item_fk',
      columns: [t.tenantId, t.itemId],
      foreignColumns: [items.tenantId, items.id],
    }),
    unique('quotation_items_line_key').on(t.quotationId, t.lineNo),
    check('quotation_items_quantity_chk', sql`${t.quantity} > 0`),
    check('quotation_items_amounts_chk', sql`${t.unitPrice} >= 0 AND ${t.discountAmount} >= 0`),
  ],
);

export const invoices = pgTable(
  'invoices',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    tenantId: uuid('tenant_id')
      .notNull()
      .references(() => tenants.id),
    customerId: uuid('customer_id').notNull(),
    /** NULL while draft; assigned at issue (INV-004). */
    invoiceNumber: text('invoice_number'),
    invoiceType: text('invoice_type')
      .$type<'standard' | 'opening_balance'>()
      .notNull()
      .default('standard'),
    invoiceDate: date('invoice_date').notNull(),
    dueDate: date('due_date').notNull(),
    ...documentTotals,
    amountPaid: moneyDefault0('amount_paid'),
    amountCredited: moneyDefault0('amount_credited'),
    balanceDue: money('balance_due').generatedAlwaysAs(
      sql`total_amount - amount_paid - amount_credited`,
    ),
    status: text('status').$type<InvoiceStatus>().notNull().default('draft'),
    quotationId: uuid('quotation_id'),
    customerSnapshot: jsonb('customer_snapshot').$type<PartySnapshot>(),
    sellerSnapshot: jsonb('seller_snapshot').$type<PartySnapshot>(),
    /** True when issued by a VAT-registered business: printed as a "Tax Invoice". */
    isTaxInvoice: boolean('is_tax_invoice').notNull().default(false),
    notes: text('notes'),
    version: integer('version').notNull().default(1),
    createdBy: uuid('created_by')
      .notNull()
      .references(() => users.id),
    issuedAt: timestamp('issued_at', { withTimezone: true }),
    issuedBy: uuid('issued_by').references(() => users.id),
    cancelledAt: timestamp('cancelled_at', { withTimezone: true }),
    cancelledBy: uuid('cancelled_by').references(() => users.id),
    cancelReason: text('cancel_reason'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    unique('invoices_tenant_id_id_key').on(t.tenantId, t.id),
    unique('invoices_tenant_number_key').on(t.tenantId, t.invoiceNumber),
    unique('invoices_tenant_quotation_key').on(t.tenantId, t.quotationId),
    foreignKey({
      name: 'invoices_customer_fk',
      columns: [t.tenantId, t.customerId],
      foreignColumns: [customers.tenantId, customers.id],
    }),
    foreignKey({
      name: 'invoices_quotation_fk',
      columns: [t.tenantId, t.quotationId],
      foreignColumns: [quotations.tenantId, quotations.id],
    }),
    index('invoices_tenant_customer_idx').on(t.tenantId, t.customerId, t.status),
    index('invoices_tenant_date_idx').on(t.tenantId, t.invoiceDate),
    index('invoices_tenant_due_idx').on(t.tenantId, t.dueDate),
    check(
      'invoices_status_chk',
      sql`${t.status} IN ('draft','issued','partially_paid','paid','cancelled')`,
    ),
    check('invoices_type_chk', sql`${t.invoiceType} IN ('standard','opening_balance')`),
    check('invoices_due_chk', sql`${t.dueDate} >= ${t.invoiceDate}`),
    check('invoices_number_chk', sql`${t.status} = 'draft' OR ${t.invoiceNumber} IS NOT NULL`),
    check(
      'invoices_settlement_chk',
      sql`${t.amountPaid} >= 0 AND ${t.amountCredited} >= 0 AND ${t.amountPaid} + ${t.amountCredited} <= ${t.totalAmount}`,
    ),
    check(
      'invoices_cancel_chk',
      sql`(${t.status} = 'cancelled') = (${t.cancelledAt} IS NOT NULL AND ${t.cancelReason} IS NOT NULL)`,
    ),
  ],
);

export const invoiceItems = pgTable(
  'invoice_items',
  { ...lineColumns(), invoiceId: uuid('invoice_id').notNull() },
  (t) => [
    foreignKey({
      name: 'invoice_items_invoice_fk',
      columns: [t.tenantId, t.invoiceId],
      foreignColumns: [invoices.tenantId, invoices.id],
    }).onDelete('cascade'),
    foreignKey({
      name: 'invoice_items_item_fk',
      columns: [t.tenantId, t.itemId],
      foreignColumns: [items.tenantId, items.id],
    }),
    unique('invoice_items_line_key').on(t.invoiceId, t.lineNo),
    check('invoice_items_quantity_chk', sql`${t.quantity} > 0`),
    check('invoice_items_amounts_chk', sql`${t.unitPrice} >= 0 AND ${t.discountAmount} >= 0`),
  ],
);

/**
 * One row per posted taxable line; the only source for VAT reports (DATABASE_ERD.md §4.3).
 * Append-only: reversals are new rows with negated amounts.
 */
export const taxTransactionLines = pgTable(
  'tax_transaction_lines',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    tenantId: uuid('tenant_id')
      .notNull()
      .references(() => tenants.id),
    sourceType: text('source_type')
      .$type<'invoice' | 'credit_note' | 'purchase_bill' | 'expense'>()
      .notNull(),
    sourceId: uuid('source_id').notNull(),
    sourceLineId: uuid('source_line_id'),
    transactionDate: date('transaction_date').notNull(),
    direction: text('direction').$type<'output' | 'input'>().notNull(),
    taxCodeId: uuid('tax_code_id')
      .notNull()
      .references(() => taxCodes.id),
    taxTreatment: text('tax_treatment').$type<TaxTreatment>().notNull(),
    taxableAmount: money('taxable_amount').notNull(),
    taxRate: numeric('tax_rate', { precision: 7, scale: 4 }).notNull(),
    taxAmount: money('tax_amount').notNull(),
    recoverableAmount: moneyDefault0('recoverable_amount'),
    isReversal: boolean('is_reversal').notNull().default(false),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index('tax_lines_tenant_date_idx').on(t.tenantId, t.transactionDate, t.direction),
    index('tax_lines_source_idx').on(t.tenantId, t.sourceType, t.sourceId),
    check(
      'tax_lines_source_chk',
      sql`${t.sourceType} IN ('invoice','credit_note','purchase_bill','expense')`,
    ),
    check('tax_lines_direction_chk', sql`${t.direction} IN ('output','input')`),
  ],
);
