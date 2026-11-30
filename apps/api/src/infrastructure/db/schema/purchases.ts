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
  text,
  timestamp,
  unique,
  uuid,
} from 'drizzle-orm/pg-core';
import { tenants, users } from './access.js';
import { bankAccounts, type PaymentMethod } from './banking.js';
import { expenseCategories, suppliers } from './master-data.js';
import { documentTotals, lineColumns, money, moneyDefault0, type PartySnapshot } from './sales.js';
import { taxCodes, type TaxTreatment } from './tax.js';

// Purchase bills, supplier payments and expenses (DATABASE_ERD.md §4.6). Guards, RLS and the
// duplicate supplier-invoice index are in drizzle/0013_purchases_rls_and_guards.sql.

/** Stored statuses. "overdue" is derived like for invoices. */
export const BILL_STATUSES = ['draft', 'posted', 'partially_paid', 'paid', 'void'] as const;
export type BillStatus = (typeof BILL_STATUSES)[number];

export const purchaseBills = pgTable(
  'purchase_bills',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    tenantId: uuid('tenant_id')
      .notNull()
      .references(() => tenants.id),
    supplierId: uuid('supplier_id').notNull(),
    /** The supplier's own invoice number (checked for duplicates, PUR-002). */
    supplierInvoiceNumber: text('supplier_invoice_number'),
    /** Our number, assigned on posting (BILL-00001). */
    internalReference: text('internal_reference'),
    billType: text('bill_type')
      .$type<'standard' | 'opening_balance'>()
      .notNull()
      .default('standard'),
    billDate: date('bill_date').notNull(),
    dueDate: date('due_date').notNull(),
    ...documentTotals,
    amountPaid: moneyDefault0('amount_paid'),
    balanceDue: money('balance_due').generatedAlwaysAs(sql`total_amount - amount_paid`),
    /** Input VAT that can be reclaimed (VAT-002); the rest is a cost. */
    recoverableTax: moneyDefault0('recoverable_tax'),
    status: text('status').$type<BillStatus>().notNull().default('draft'),
    supplierSnapshot: jsonb('supplier_snapshot').$type<PartySnapshot>(),
    notes: text('notes'),
    version: integer('version').notNull().default(1),
    createdBy: uuid('created_by')
      .notNull()
      .references(() => users.id),
    postedAt: timestamp('posted_at', { withTimezone: true }),
    postedBy: uuid('posted_by').references(() => users.id),
    voidedAt: timestamp('voided_at', { withTimezone: true }),
    voidedBy: uuid('voided_by').references(() => users.id),
    voidReason: text('void_reason'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    unique('purchase_bills_tenant_id_id_key').on(t.tenantId, t.id),
    unique('purchase_bills_tenant_reference_key').on(t.tenantId, t.internalReference),
    foreignKey({
      name: 'purchase_bills_supplier_fk',
      columns: [t.tenantId, t.supplierId],
      foreignColumns: [suppliers.tenantId, suppliers.id],
    }),
    index('purchase_bills_tenant_supplier_idx').on(t.tenantId, t.supplierId, t.status),
    index('purchase_bills_tenant_date_idx').on(t.tenantId, t.billDate),
    check(
      'purchase_bills_status_chk',
      sql`${t.status} IN ('draft','posted','partially_paid','paid','void')`,
    ),
    check('purchase_bills_type_chk', sql`${t.billType} IN ('standard','opening_balance')`),
    check('purchase_bills_due_chk', sql`${t.dueDate} >= ${t.billDate}`),
    check(
      'purchase_bills_reference_chk',
      sql`${t.status} = 'draft' OR ${t.internalReference} IS NOT NULL`,
    ),
    check(
      'purchase_bills_paid_chk',
      sql`${t.amountPaid} >= 0 AND ${t.amountPaid} <= ${t.totalAmount}`,
    ),
    check(
      'purchase_bills_void_chk',
      sql`(${t.status} = 'void') = (${t.voidedAt} IS NOT NULL AND ${t.voidReason} IS NOT NULL)`,
    ),
  ],
);

export const purchaseItems = pgTable(
  'purchase_items',
  {
    ...lineColumns(),
    purchaseBillId: uuid('purchase_bill_id').notNull(),
    expenseCategoryId: uuid('expense_category_id'),
    /** Snapshot of the code's recoverability, and the self-assessed VAT for reverse charge. */
    isRecoverable: boolean('is_recoverable').notNull().default(true),
    selfAssessedTax: moneyDefault0('self_assessed_tax'),
  },
  (t) => [
    foreignKey({
      name: 'purchase_items_bill_fk',
      columns: [t.tenantId, t.purchaseBillId],
      foreignColumns: [purchaseBills.tenantId, purchaseBills.id],
    }).onDelete('cascade'),
    foreignKey({
      name: 'purchase_items_category_fk',
      columns: [t.tenantId, t.expenseCategoryId],
      foreignColumns: [expenseCategories.tenantId, expenseCategories.id],
    }),
    unique('purchase_items_line_key').on(t.purchaseBillId, t.lineNo),
    check('purchase_items_quantity_chk', sql`${t.quantity} > 0`),
    check('purchase_items_amounts_chk', sql`${t.unitPrice} >= 0 AND ${t.discountAmount} >= 0`),
  ],
);

export const supplierPayments = pgTable(
  'supplier_payments',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    tenantId: uuid('tenant_id')
      .notNull()
      .references(() => tenants.id),
    supplierId: uuid('supplier_id').notNull(),
    paymentNumber: text('payment_number').notNull(),
    paymentDate: date('payment_date').notNull(),
    paymentMethod: text('payment_method').$type<PaymentMethod>().notNull(),
    bankAccountId: uuid('bank_account_id').notNull(),
    amount: money('amount').notNull(),
    allocatedAmount: moneyDefault0('allocated_amount'),
    unallocatedAmount: money('unallocated_amount').generatedAlwaysAs(
      sql`amount - allocated_amount`,
    ),
    reference: text('reference'),
    notes: text('notes'),
    status: text('status').$type<'posted' | 'void'>().notNull().default('posted'),
    voidedAt: timestamp('voided_at', { withTimezone: true }),
    voidedBy: uuid('voided_by').references(() => users.id),
    voidReason: text('void_reason'),
    createdBy: uuid('created_by')
      .notNull()
      .references(() => users.id),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    unique('supplier_payments_tenant_id_id_key').on(t.tenantId, t.id),
    unique('supplier_payments_tenant_number_key').on(t.tenantId, t.paymentNumber),
    foreignKey({
      name: 'supplier_payments_supplier_fk',
      columns: [t.tenantId, t.supplierId],
      foreignColumns: [suppliers.tenantId, suppliers.id],
    }),
    foreignKey({
      name: 'supplier_payments_account_fk',
      columns: [t.tenantId, t.bankAccountId],
      foreignColumns: [bankAccounts.tenantId, bankAccounts.id],
    }),
    index('supplier_payments_tenant_supplier_idx').on(t.tenantId, t.supplierId, t.paymentDate),
    check(
      'supplier_payments_method_chk',
      sql`${t.paymentMethod} IN ('cash','bank_transfer','card','cheque','other')`,
    ),
    check('supplier_payments_status_chk', sql`${t.status} IN ('posted','void')`),
    check('supplier_payments_amount_chk', sql`${t.amount} > 0`),
    check(
      'supplier_payments_allocated_chk',
      sql`${t.allocatedAmount} >= 0 AND ${t.allocatedAmount} <= ${t.amount}`,
    ),
    check(
      'supplier_payments_void_chk',
      sql`(${t.status} = 'void') = (${t.voidedAt} IS NOT NULL AND ${t.voidReason} IS NOT NULL)`,
    ),
  ],
);

export const supplierPaymentAllocations = pgTable(
  'supplier_payment_allocations',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    tenantId: uuid('tenant_id')
      .notNull()
      .references(() => tenants.id),
    supplierPaymentId: uuid('supplier_payment_id').notNull(),
    purchaseBillId: uuid('purchase_bill_id').notNull(),
    allocatedAmount: money('allocated_amount').notNull(),
    allocationDate: date('allocation_date').notNull(),
    reversedAt: timestamp('reversed_at', { withTimezone: true }),
    createdBy: uuid('created_by')
      .notNull()
      .references(() => users.id),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    foreignKey({
      name: 'supplier_payment_allocations_payment_fk',
      columns: [t.tenantId, t.supplierPaymentId],
      foreignColumns: [supplierPayments.tenantId, supplierPayments.id],
    }),
    foreignKey({
      name: 'supplier_payment_allocations_bill_fk',
      columns: [t.tenantId, t.purchaseBillId],
      foreignColumns: [purchaseBills.tenantId, purchaseBills.id],
    }),
    index('supplier_payment_allocations_payment_idx').on(t.supplierPaymentId),
    index('supplier_payment_allocations_bill_idx').on(t.purchaseBillId),
    check('supplier_payment_allocations_amount_chk', sql`${t.allocatedAmount} > 0`),
  ],
);

export const expenses = pgTable(
  'expenses',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    tenantId: uuid('tenant_id')
      .notNull()
      .references(() => tenants.id),
    /** Assigned on posting (EXP-00001). */
    expenseNumber: text('expense_number'),
    expenseDate: date('expense_date').notNull(),
    categoryId: uuid('category_id').notNull(),
    supplierId: uuid('supplier_id'),
    description: text('description').notNull(),
    /** What was typed, and whether it included VAT (EXP-006). */
    enteredAmount: money('entered_amount').notNull(),
    amountIncludesTax: boolean('amount_includes_tax').notNull().default(true),
    /** Net of VAT. */
    amount: money('amount').notNull(),
    taxCodeId: uuid('tax_code_id')
      .notNull()
      .references(() => taxCodes.id),
    taxTreatment: text('tax_treatment').$type<TaxTreatment>().notNull(),
    taxRate: numeric('tax_rate', { precision: 7, scale: 4 }).notNull(),
    taxAmount: moneyDefault0('tax_amount'),
    isRecoverable: boolean('is_recoverable').notNull().default(true),
    recoverableTax: moneyDefault0('recoverable_tax'),
    totalAmount: money('total_amount').notNull(),
    paymentMethod: text('payment_method').$type<PaymentMethod>().notNull(),
    bankAccountId: uuid('bank_account_id').notNull(),
    reference: text('reference'),
    status: text('status').$type<'draft' | 'posted' | 'void'>().notNull().default('draft'),
    version: integer('version').notNull().default(1),
    createdBy: uuid('created_by')
      .notNull()
      .references(() => users.id),
    postedAt: timestamp('posted_at', { withTimezone: true }),
    postedBy: uuid('posted_by').references(() => users.id),
    voidedAt: timestamp('voided_at', { withTimezone: true }),
    voidedBy: uuid('voided_by').references(() => users.id),
    voidReason: text('void_reason'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    unique('expenses_tenant_id_id_key').on(t.tenantId, t.id),
    unique('expenses_tenant_number_key').on(t.tenantId, t.expenseNumber),
    foreignKey({
      name: 'expenses_category_fk',
      columns: [t.tenantId, t.categoryId],
      foreignColumns: [expenseCategories.tenantId, expenseCategories.id],
    }),
    foreignKey({
      name: 'expenses_supplier_fk',
      columns: [t.tenantId, t.supplierId],
      foreignColumns: [suppliers.tenantId, suppliers.id],
    }),
    foreignKey({
      name: 'expenses_account_fk',
      columns: [t.tenantId, t.bankAccountId],
      foreignColumns: [bankAccounts.tenantId, bankAccounts.id],
    }),
    index('expenses_tenant_date_idx').on(t.tenantId, t.expenseDate),
    index('expenses_tenant_category_idx').on(t.tenantId, t.categoryId),
    check('expenses_status_chk', sql`${t.status} IN ('draft','posted','void')`),
    check(
      'expenses_method_chk',
      sql`${t.paymentMethod} IN ('cash','bank_transfer','card','cheque','other')`,
    ),
    check('expenses_amount_chk', sql`${t.enteredAmount} > 0 AND ${t.amount} >= 0`),
    check('expenses_total_chk', sql`${t.totalAmount} = ${t.amount} + ${t.taxAmount}`),
    check('expenses_number_chk', sql`${t.status} = 'draft' OR ${t.expenseNumber} IS NOT NULL`),
    check(
      'expenses_void_chk',
      sql`(${t.status} = 'void') = (${t.voidedAt} IS NOT NULL AND ${t.voidReason} IS NOT NULL)`,
    ),
  ],
);
