import { z } from 'zod';
import { documentFields, isoDate } from './document-builder.js';

export const createQuotationSchema = z
  .object({
    ...documentFields,
    quotationDate: isoDate.optional(),
    expiryDate: isoDate.nullable().optional(),
    terms: z.string().trim().max(5000).nullable().optional(),
  })
  .strict();

export const updateQuotationSchema = z
  .object({
    customerId: documentFields.customerId.optional(),
    lines: documentFields.lines.optional(),
    documentDiscount: documentFields.documentDiscount,
    pricesIncludeTax: documentFields.pricesIncludeTax,
    notes: documentFields.notes,
    quotationDate: isoDate.optional(),
    expiryDate: isoDate.nullable().optional(),
    terms: z.string().trim().max(5000).nullable().optional(),
  })
  .strict()
  .refine((v) => Object.keys(v).length > 0, 'Nothing to update');

export const convertQuotationSchema = z
  .object({
    invoiceDate: isoDate.optional(),
    dueDate: isoDate.optional(),
  })
  .strict();

export const QUOTATION_LIST_STATUSES = [
  'draft',
  'sent',
  'accepted',
  'rejected',
  'expired',
  'converted',
] as const;

export const listQuotationsSchema = z
  .object({
    page: z.coerce.number().int().min(1).default(1),
    pageSize: z.coerce.number().int().min(1).max(100).default(25),
    search: z.string().trim().max(100).optional(),
    status: z.enum(QUOTATION_LIST_STATUSES).optional(),
    customerId: z.string().uuid().optional(),
    from: isoDate.optional(),
    to: isoDate.optional(),
    sort: z
      .enum(['quotationDate', '-quotationDate', 'quotationNumber', '-quotationNumber'])
      .default('-quotationDate'),
  })
  .strict();

export type CreateQuotationInput = z.infer<typeof createQuotationSchema>;
export type UpdateQuotationInput = z.infer<typeof updateQuotationSchema>;
export type ConvertQuotationInput = z.infer<typeof convertQuotationSchema>;
export type ListQuotationsQuery = z.infer<typeof listQuotationsSchema>;
