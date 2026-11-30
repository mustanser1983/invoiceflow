import { sql } from 'drizzle-orm';
import {
  check,
  date,
  foreignKey,
  index,
  numeric,
  pgTable,
  smallint,
  text,
  timestamp,
  unique,
  uuid,
} from 'drizzle-orm/pg-core';
import { tenants, users } from './access.js';
import { customers } from './master-data.js';
import { invoices } from './sales.js';

// Bank/cash accounts, their transactions, and customer receipts (DATABASE_ERD.md §4.5, §4.7).
// RLS, append-only rules and receipt guards are in drizzle/0011_banking_receipts_rls.sql.

const money = (name: string) => numeric(name, { precision: 19, scale: 4 });

export const ACCOUNT_TYPES = ['bank', 'cash'] as const;
export type AccountType = (typeof ACCOUNT_TYPES)[number];

export const bankAccounts = pgTable(
  'bank_accounts',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    tenantId: uuid('tenant_id')
      .notNull()
      .references(() => tenants.id),
    accountName: text('account_name').notNull(),
    accountType: text('account_type').$type<AccountType>().notNull(),
    bankName: text('bank_name'),
    /** Last 4 digits only; full account numbers and IBANs are never stored. */
    accountNumberLast4: text('account_number_last4'),
    ibanLast4: text('iban_last4'),
    currencyCode: text('currency_code').notNull().default('AED'),
    openingBalance: money('opening_balance').notNull().default('0'),
    openingBalanceDate: date('opening_balance_date').notNull(),
    status: text('status').$type<'active' | 'inactive'>().notNull().default('active'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    unique('bank_accounts_tenant_id_id_key').on(t.tenantId, t.id),
    unique('bank_accounts_tenant_name_key').on(t.tenantId, t.accountName),
    check('bank_accounts_type_chk', sql`${t.accountType} IN ('bank','cash')`),
    check('bank_accounts_status_chk', sql`${t.status} IN ('active','inactive')`),
    check('bank_accounts_currency_chk', sql`${t.currencyCode} ~ '^[A-Z]{3}$'`),
    check(
      'bank_accounts_last4_chk',
      sql`(${t.accountNumberLast4} IS NULL OR ${t.accountNumberLast4} ~ '^[0-9]{4}$') AND (${t.ibanLast4} IS NULL OR ${t.ibanLast4} ~ '^[0-9A-Z]{4}$')`,
    ),
  ],
);

export const BANK_TRANSACTION_TYPES = [
  'receipt',
  'supplier_payment',
  'expense',
  'deposit',
  'withdrawal',
  'transfer_in',
  'transfer_out',
  'reversal',
] as const;
export type BankTransactionType = (typeof BANK_TRANSACTION_TYPES)[number];

/** Append-only. Balance = opening balance + Σ(direction × amount) (BNK-005). */
export const bankTransactions = pgTable(
  'bank_transactions',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    tenantId: uuid('tenant_id')
      .notNull()
      .references(() => tenants.id),
    bankAccountId: uuid('bank_account_id').notNull(),
    transactionDate: date('transaction_date').notNull(),
    transactionType: text('transaction_type').$type<BankTransactionType>().notNull(),
    /** +1 money in, −1 money out. */
    direction: smallint('direction').notNull(),
    amount: money('amount').notNull(),
    reference: text('reference'),
    description: text('description'),
    /** The document that caused it ('receipt', ...); NULL for manual entries. */
    sourceType: text('source_type'),
    sourceId: uuid('source_id'),
    reversesId: uuid('reverses_id'),
    createdBy: uuid('created_by')
      .notNull()
      .references(() => users.id),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    foreignKey({
      name: 'bank_transactions_account_fk',
      columns: [t.tenantId, t.bankAccountId],
      foreignColumns: [bankAccounts.tenantId, bankAccounts.id],
    }),
    index('bank_transactions_account_date_idx').on(t.tenantId, t.bankAccountId, t.transactionDate),
    check(
      'bank_transactions_type_chk',
      sql`${t.transactionType} IN ('receipt','supplier_payment','expense','deposit','withdrawal','transfer_in','transfer_out','reversal')`,
    ),
    check('bank_transactions_direction_chk', sql`${t.direction} IN (1, -1)`),
    check('bank_transactions_amount_chk', sql`${t.amount} > 0`),
    check('bank_transactions_source_chk', sql`(${t.sourceType} IS NULL) = (${t.sourceId} IS NULL)`),
  ],
);

export const PAYMENT_METHODS = ['cash', 'bank_transfer', 'card', 'cheque', 'other'] as const;
export type PaymentMethod = (typeof PAYMENT_METHODS)[number];

export const receipts = pgTable(
  'receipts',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    tenantId: uuid('tenant_id')
      .notNull()
      .references(() => tenants.id),
    customerId: uuid('customer_id').notNull(),
    receiptNumber: text('receipt_number').notNull(),
    receiptDate: date('receipt_date').notNull(),
    paymentMethod: text('payment_method').$type<PaymentMethod>().notNull(),
    bankAccountId: uuid('bank_account_id').notNull(),
    amount: money('amount').notNull(),
    allocatedAmount: money('allocated_amount').notNull().default('0'),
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
    unique('receipts_tenant_id_id_key').on(t.tenantId, t.id),
    unique('receipts_tenant_number_key').on(t.tenantId, t.receiptNumber),
    foreignKey({
      name: 'receipts_customer_fk',
      columns: [t.tenantId, t.customerId],
      foreignColumns: [customers.tenantId, customers.id],
    }),
    foreignKey({
      name: 'receipts_account_fk',
      columns: [t.tenantId, t.bankAccountId],
      foreignColumns: [bankAccounts.tenantId, bankAccounts.id],
    }),
    index('receipts_tenant_customer_idx').on(t.tenantId, t.customerId, t.receiptDate),
    check(
      'receipts_method_chk',
      sql`${t.paymentMethod} IN ('cash','bank_transfer','card','cheque','other')`,
    ),
    check('receipts_status_chk', sql`${t.status} IN ('posted','void')`),
    check('receipts_amount_chk', sql`${t.amount} > 0`),
    // Integrity rule 6: allocations never exceed the receipt.
    check(
      'receipts_allocated_chk',
      sql`${t.allocatedAmount} >= 0 AND ${t.allocatedAmount} <= ${t.amount}`,
    ),
    check(
      'receipts_void_chk',
      sql`(${t.status} = 'void') = (${t.voidedAt} IS NOT NULL AND ${t.voidReason} IS NOT NULL)`,
    ),
  ],
);

export const receiptAllocations = pgTable(
  'receipt_allocations',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    tenantId: uuid('tenant_id')
      .notNull()
      .references(() => tenants.id),
    receiptId: uuid('receipt_id').notNull(),
    invoiceId: uuid('invoice_id').notNull(),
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
      name: 'receipt_allocations_receipt_fk',
      columns: [t.tenantId, t.receiptId],
      foreignColumns: [receipts.tenantId, receipts.id],
    }),
    foreignKey({
      name: 'receipt_allocations_invoice_fk',
      columns: [t.tenantId, t.invoiceId],
      foreignColumns: [invoices.tenantId, invoices.id],
    }),
    index('receipt_allocations_receipt_idx').on(t.receiptId),
    index('receipt_allocations_invoice_idx').on(t.invoiceId),
    // Integrity rule 5: no zero or negative allocations.
    check('receipt_allocations_amount_chk', sql`${t.allocatedAmount} > 0`),
  ],
);

/** Money moved between two of the business's own accounts (BNK-003). */
export const accountTransfers = pgTable(
  'account_transfers',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    tenantId: uuid('tenant_id')
      .notNull()
      .references(() => tenants.id),
    transferNumber: text('transfer_number').notNull(),
    transferDate: date('transfer_date').notNull(),
    sourceAccountId: uuid('source_account_id').notNull(),
    destinationAccountId: uuid('destination_account_id').notNull(),
    amount: money('amount').notNull(),
    reference: text('reference'),
    description: text('description'),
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
    unique('account_transfers_tenant_id_id_key').on(t.tenantId, t.id),
    unique('account_transfers_tenant_number_key').on(t.tenantId, t.transferNumber),
    foreignKey({
      name: 'account_transfers_source_fk',
      columns: [t.tenantId, t.sourceAccountId],
      foreignColumns: [bankAccounts.tenantId, bankAccounts.id],
    }),
    foreignKey({
      name: 'account_transfers_destination_fk',
      columns: [t.tenantId, t.destinationAccountId],
      foreignColumns: [bankAccounts.tenantId, bankAccounts.id],
    }),
    index('account_transfers_tenant_date_idx').on(t.tenantId, t.transferDate),
    check('account_transfers_amount_chk', sql`${t.amount} > 0`),
    check('account_transfers_accounts_chk', sql`${t.sourceAccountId} <> ${t.destinationAccountId}`),
    check('account_transfers_status_chk', sql`${t.status} IN ('posted','void')`),
    check(
      'account_transfers_void_chk',
      sql`(${t.status} = 'void') = (${t.voidedAt} IS NOT NULL AND ${t.voidReason} IS NOT NULL)`,
    ),
  ],
);
