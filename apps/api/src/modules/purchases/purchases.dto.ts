import { z } from 'zod';
import { PAYMENT_METHODS } from '../../infrastructure/db/schema/index.js';
import { moneyString } from '../items/items.dto.js';
import { isoDate, lineInputSchema } from '../sales/document-builder.js';

// ---- Purchase bills ----

export const billLineSchema = lineInputSchema.extend({
  expenseCategoryId: z.string().uuid().optional(),
});
export type BillLineInput = z.infer<typeof billLineSchema>;

const billFields = {
  supplierId: z.string().uuid('Choose a supplier'),
  supplierInvoiceNumber: z.string().trim().min(1).max(60).nullable().optional(),
  billDate: isoDate.optional(),
  dueDate: isoDate.optional(),
  lines: z.array(billLineSchema).min(1, 'Add at least one line').max(200),
  documentDiscount: moneyString.optional(),
  pricesIncludeTax: z.boolean().optional(),
  notes: z.string().trim().max(2000).nullable().optional(),
};

export const createBillSchema = z.object(billFields).strict();

export const updateBillSchema = z
  .object({
    supplierId: billFields.supplierId.optional(),
    supplierInvoiceNumber: billFields.supplierInvoiceNumber,
    billDate: billFields.billDate,
    dueDate: billFields.dueDate,
    lines: billFields.lines.optional(),
    documentDiscount: billFields.documentDiscount,
    pricesIncludeTax: billFields.pricesIncludeTax,
    notes: billFields.notes,
  })
  .strict()
  .refine((v) => Object.keys(v).length > 0, 'Nothing to update');

export const voidSchema = z
  .object({ reason: z.string().trim().min(3, 'Give a reason').max(500) })
  .strict();

export const listBillsSchema = z
  .object({
    page: z.coerce.number().int().min(1).default(1),
    pageSize: z.coerce.number().int().min(1).max(100).default(25),
    search: z.string().trim().max(100).optional(),
    status: z.enum(['draft', 'posted', 'partially_paid', 'paid', 'overdue', 'void']).optional(),
    supplierId: z.string().uuid().optional(),
    from: isoDate.optional(),
    to: isoDate.optional(),
  })
  .strict();

export const duplicateBillQuerySchema = z
  .object({
    supplierId: z.string().uuid(),
    supplierInvoiceNumber: z.string().trim().min(1).max(60),
    excludeId: z.string().uuid().optional(),
  })
  .strict();

export type CreateBillInput = z.infer<typeof createBillSchema>;
export type UpdateBillInput = z.infer<typeof updateBillSchema>;
export type VoidInput = z.infer<typeof voidSchema>;
export type ListBillsQuery = z.infer<typeof listBillsSchema>;
export type DuplicateBillQuery = z.infer<typeof duplicateBillQuerySchema>;

// ---- Supplier payments ----

const positiveAmount = moneyString
  .regex(/^\d+(\.\d{1,2})?$/, 'Use at most 2 decimals')
  .refine((v) => Number(v) > 0, 'Must be greater than zero');

const billAllocations = z
  .array(z.object({ billId: z.string().uuid(), amount: positiveAmount }).strict())
  .max(100)
  .refine(
    (list) => new Set(list.map((a) => a.billId)).size === list.length,
    'Each bill may appear only once',
  );

export const createSupplierPaymentSchema = z
  .object({
    supplierId: z.string().uuid('Choose a supplier'),
    paymentDate: isoDate.optional(),
    paymentMethod: z.enum(PAYMENT_METHODS),
    bankAccountId: z.string().uuid('Choose the account the money came from'),
    amount: positiveAmount,
    reference: z.string().trim().max(100).nullable().optional(),
    notes: z.string().trim().max(2000).nullable().optional(),
    allocations: billAllocations.optional(),
  })
  .strict();

export const allocatePaymentSchema = z
  .object({ allocations: billAllocations.refine((l) => l.length > 0, 'Add at least one bill') })
  .strict();

export const listSupplierPaymentsSchema = z
  .object({
    page: z.coerce.number().int().min(1).default(1),
    pageSize: z.coerce.number().int().min(1).max(100).default(25),
    search: z.string().trim().max(100).optional(),
    supplierId: z.string().uuid().optional(),
    status: z.enum(['posted', 'void', 'all']).default('posted'),
    from: isoDate.optional(),
    to: isoDate.optional(),
  })
  .strict();

export type BillAllocationInput = { billId: string; amount: string };
export type CreateSupplierPaymentInput = z.infer<typeof createSupplierPaymentSchema>;
export type AllocatePaymentInput = z.infer<typeof allocatePaymentSchema>;
export type ListSupplierPaymentsQuery = z.infer<typeof listSupplierPaymentsSchema>;

// ---- Expenses ----

const expenseFields = {
  expenseDate: isoDate.optional(),
  categoryId: z.string().uuid('Choose a category'),
  supplierId: z.string().uuid().nullable().optional(),
  description: z.string().trim().min(1).max(500).optional(),
  amount: positiveAmount,
  /** EXP-006: receipts usually show the VAT-inclusive total, so that is the default. */
  amountIncludesTax: z.boolean().optional(),
  taxCodeId: z.string().uuid().optional(),
  paymentMethod: z.enum(PAYMENT_METHODS).optional(),
  bankAccountId: z.string().uuid().optional(),
  reference: z.string().trim().max(100).nullable().optional(),
};

/** EXP-005: amount and category are enough; date, account, method and VAT code default. */
export const createExpenseSchema = z.object(expenseFields).strict();

export const updateExpenseSchema = z
  .object({
    expenseDate: expenseFields.expenseDate,
    categoryId: expenseFields.categoryId.optional(),
    supplierId: expenseFields.supplierId,
    description: expenseFields.description,
    amount: expenseFields.amount.optional(),
    amountIncludesTax: expenseFields.amountIncludesTax,
    taxCodeId: expenseFields.taxCodeId,
    paymentMethod: expenseFields.paymentMethod,
    bankAccountId: expenseFields.bankAccountId,
    reference: expenseFields.reference,
  })
  .strict()
  .refine((v) => Object.keys(v).length > 0, 'Nothing to update');

export const listExpensesSchema = z
  .object({
    page: z.coerce.number().int().min(1).default(1),
    pageSize: z.coerce.number().int().min(1).max(100).default(25),
    search: z.string().trim().max(100).optional(),
    status: z.enum(['draft', 'posted', 'void']).optional(),
    categoryId: z.string().uuid().optional(),
    from: isoDate.optional(),
    to: isoDate.optional(),
  })
  .strict();

export type CreateExpenseInput = z.infer<typeof createExpenseSchema>;
export type UpdateExpenseInput = z.infer<typeof updateExpenseSchema>;
export type ListExpensesQuery = z.infer<typeof listExpensesSchema>;
