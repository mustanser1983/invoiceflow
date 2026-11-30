import { z } from 'zod';
import { PAYMENT_METHODS } from '../../infrastructure/db/schema/index.js';
import { moneyString } from '../items/items.dto.js';
import { isoDate } from '../sales/document-builder.js';

/** A positive amount: up to 2 decimals (fils). */
const positiveAmount = moneyString
  .regex(/^\d+(\.\d{1,2})?$/, 'Use at most 2 decimals')
  .refine((v) => Number(v) > 0, 'Must be greater than zero');

export const allocationSchema = z
  .object({ invoiceId: z.string().uuid(), amount: positiveAmount })
  .strict();

const allocations = z
  .array(allocationSchema)
  .max(100)
  .refine(
    (list) => new Set(list.map((a) => a.invoiceId)).size === list.length,
    'Each invoice may appear only once',
  );

export const createReceiptSchema = z
  .object({
    customerId: z.string().uuid('Choose a customer'),
    receiptDate: isoDate.optional(),
    paymentMethod: z.enum(PAYMENT_METHODS),
    bankAccountId: z.string().uuid('Choose where the money went'),
    amount: positiveAmount,
    reference: z.string().trim().max(100).nullable().optional(),
    notes: z.string().trim().max(2000).nullable().optional(),
    allocations: allocations.optional(),
  })
  .strict();

export const allocateReceiptSchema = z
  .object({ allocations: allocations.refine((l) => l.length > 0, 'Add at least one invoice') })
  .strict();

export const voidReceiptSchema = z
  .object({ reason: z.string().trim().min(3, 'Give a reason').max(500) })
  .strict();

export const listReceiptsSchema = z
  .object({
    page: z.coerce.number().int().min(1).default(1),
    pageSize: z.coerce.number().int().min(1).max(100).default(25),
    search: z.string().trim().max(100).optional(),
    customerId: z.string().uuid().optional(),
    paymentMethod: z.enum(PAYMENT_METHODS).optional(),
    status: z.enum(['posted', 'void', 'all']).default('posted'),
    from: isoDate.optional(),
    to: isoDate.optional(),
  })
  .strict();

export type AllocationInput = z.infer<typeof allocationSchema>;
export type CreateReceiptInput = z.infer<typeof createReceiptSchema>;
export type AllocateReceiptInput = z.infer<typeof allocateReceiptSchema>;
export type VoidReceiptInput = z.infer<typeof voidReceiptSchema>;
export type ListReceiptsQuery = z.infer<typeof listReceiptsSchema>;
