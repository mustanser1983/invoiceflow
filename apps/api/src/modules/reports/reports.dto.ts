import { z } from 'zod';
import { PAYMENT_METHODS } from '../../infrastructure/db/schema/index.js';
import { isoDate } from '../sales/document-builder.js';

/** Every report: a date range (defaults to the current month) and an optional Excel export. */
const range = {
  from: isoDate.optional(),
  to: isoDate.optional(),
  format: z.enum(['json', 'xlsx']).default('json'),
};
const paging = {
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(200).default(50),
};
const rangeCheck = <T extends { from?: string; to?: string }>(v: T) =>
  !v.from || !v.to || v.from <= v.to;
const rangeMessage = { message: '"from" must be on or before "to"', path: ['from'] };

export const salesReportSchema = z
  .object({
    ...range,
    ...paging,
    customerId: z.string().uuid().optional(),
    search: z.string().trim().max(100).optional(),
    sort: z
      .enum(['invoiceDate', '-invoiceDate', 'totalAmount', '-totalAmount', 'invoiceNumber'])
      .default('invoiceDate'),
  })
  .strict()
  .refine(rangeCheck, rangeMessage);

export const quotationsReportSchema = z
  .object({
    ...range,
    ...paging,
    customerId: z.string().uuid().optional(),
    status: z.enum(['draft', 'sent', 'accepted', 'rejected', 'expired', 'converted']).optional(),
  })
  .strict()
  .refine(rangeCheck, rangeMessage);

export const collectionsReportSchema = z
  .object({
    ...range,
    ...paging,
    customerId: z.string().uuid().optional(),
    paymentMethod: z.enum(PAYMENT_METHODS).optional(),
  })
  .strict()
  .refine(rangeCheck, rangeMessage);

export const purchasesReportSchema = z
  .object({
    ...range,
    ...paging,
    supplierId: z.string().uuid().optional(),
    categoryId: z.string().uuid().optional(),
    search: z.string().trim().max(100).optional(),
  })
  .strict()
  .refine(rangeCheck, rangeMessage);

export const expensesReportSchema = z
  .object({ ...range, ...paging, categoryId: z.string().uuid().optional() })
  .strict()
  .refine(rangeCheck, rangeMessage);

export const ageingReportSchema = z
  .object({ asOf: isoDate.optional(), format: range.format })
  .strict();

export const bankReportSchema = z
  .object({ ...range, accountType: z.enum(['bank', 'cash']).optional() })
  .strict()
  .refine(rangeCheck, rangeMessage);

export const vatReportSchema = z.object(range).strict().refine(rangeCheck, rangeMessage);

export const vatTransactionsSchema = z
  .object({
    ...range,
    ...paging,
    direction: z.enum(['output', 'input']).optional(),
    taxCodeId: z.string().uuid().optional(),
  })
  .strict()
  .refine(rangeCheck, rangeMessage);

export const profitLossSchema = z.object(range).strict().refine(rangeCheck, rangeMessage);

export const DASHBOARD_PERIODS = ['today', 'week', 'month', 'quarter', 'year', 'custom'] as const;
export const dashboardSchema = z
  .object({
    period: z.enum(DASHBOARD_PERIODS).default('month'),
    from: isoDate.optional(),
    to: isoDate.optional(),
  })
  .strict()
  .refine((v) => v.period !== 'custom' || (v.from && v.to), {
    message: 'A custom period needs "from" and "to"',
    path: ['from'],
  })
  .refine(rangeCheck, rangeMessage);

export const vatPeriodsSchema = z
  .object({ count: z.coerce.number().int().min(1).max(24).default(8) })
  .strict();

export type SalesReportQuery = z.infer<typeof salesReportSchema>;
export type QuotationsReportQuery = z.infer<typeof quotationsReportSchema>;
export type CollectionsReportQuery = z.infer<typeof collectionsReportSchema>;
export type PurchasesReportQuery = z.infer<typeof purchasesReportSchema>;
export type ExpensesReportQuery = z.infer<typeof expensesReportSchema>;
export type AgeingReportQuery = z.infer<typeof ageingReportSchema>;
export type BankReportQuery = z.infer<typeof bankReportSchema>;
export type VatReportQuery = z.infer<typeof vatReportSchema>;
export type VatTransactionsQuery = z.infer<typeof vatTransactionsSchema>;
export type ProfitLossQuery = z.infer<typeof profitLossSchema>;
export type DashboardQuery = z.infer<typeof dashboardSchema>;
export type VatPeriodsQuery = z.infer<typeof vatPeriodsSchema>;
