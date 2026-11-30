import { z } from 'zod';
import { moneyString } from '../items/items.dto.js';
import { isoDate } from '../sales/document-builder.js';

export const openingBalanceSchema = z
  .object({
    /** What the customer owed on `asOfDate`. Positive only for now. */
    amount: moneyString
      .regex(/^\d+(\.\d{1,2})?$/, 'Use at most 2 decimals')
      .refine((v) => Number(v) > 0, 'Must be greater than zero'),
    asOfDate: isoDate,
    dueDate: isoDate.optional(),
  })
  .strict();

export const outstandingQuerySchema = z.object({ asOf: isoDate.optional() }).strict();

export const statementQuerySchema = z
  .object({ from: isoDate, to: isoDate })
  .strict()
  .refine((v) => v.from <= v.to, { message: '"from" must be on or before "to"', path: ['from'] });

export type OpeningBalanceInput = z.infer<typeof openingBalanceSchema>;
export type OutstandingQuery = z.infer<typeof outstandingQuerySchema>;
export type StatementQuery = z.infer<typeof statementQuerySchema>;
