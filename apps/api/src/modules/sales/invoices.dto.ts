import { z } from 'zod';
import { documentFields, isoDate } from './document-builder.js';

export const createInvoiceSchema = z
  .object({
    ...documentFields,
    invoiceDate: isoDate.optional(),
    dueDate: isoDate.optional(),
  })
  .strict();

export const updateInvoiceSchema = z
  .object({
    customerId: documentFields.customerId.optional(),
    lines: documentFields.lines.optional(),
    documentDiscount: documentFields.documentDiscount,
    pricesIncludeTax: documentFields.pricesIncludeTax,
    notes: documentFields.notes,
    invoiceDate: isoDate.optional(),
    dueDate: isoDate.optional(),
  })
  .strict()
  .refine((v) => Object.keys(v).length > 0, 'Nothing to update');

export const cancelInvoiceSchema = z
  .object({ reason: z.string().trim().min(3, 'Give a reason').max(500) })
  .strict();

export const INVOICE_LIST_STATUSES = [
  'draft',
  'issued',
  'partially_paid',
  'paid',
  'overdue',
  'cancelled',
] as const;

export const listInvoicesSchema = z
  .object({
    page: z.coerce.number().int().min(1).default(1),
    pageSize: z.coerce.number().int().min(1).max(100).default(25),
    search: z.string().trim().max(100).optional(),
    status: z.enum(INVOICE_LIST_STATUSES).optional(),
    customerId: z.string().uuid().optional(),
    from: isoDate.optional(),
    to: isoDate.optional(),
    sort: z
      .enum([
        'invoiceDate',
        '-invoiceDate',
        'dueDate',
        '-dueDate',
        'invoiceNumber',
        '-invoiceNumber',
        'totalAmount',
        '-totalAmount',
      ])
      .default('-invoiceDate'),
  })
  .strict();

export type CreateInvoiceInput = z.infer<typeof createInvoiceSchema>;
export type UpdateInvoiceInput = z.infer<typeof updateInvoiceSchema>;
export type CancelInvoiceInput = z.infer<typeof cancelInvoiceSchema>;
export type ListInvoicesQuery = z.infer<typeof listInvoicesSchema>;
