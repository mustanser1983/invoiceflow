import { z } from 'zod';
import { ACCOUNT_TYPES } from '../../infrastructure/db/schema/index.js';
import { isoDate } from '../sales/document-builder.js';

/** Signed money (an opening balance can be an overdraft). */
const signedMoney = z
  .string()
  .trim()
  .regex(/^-?\d{1,15}(\.\d{1,4})?$/, 'Enter an amount such as 1500 or -250.50');

const fields = {
  accountName: z.string().trim().min(2, 'Enter a name').max(80),
  bankName: z.string().trim().max(120).nullable(),
  // Only the last 4 digits are kept; never send or store a full account number (§6.1).
  accountNumberLast4: z
    .string()
    .regex(/^[0-9]{4}$/, 'Enter only the last 4 digits')
    .nullable(),
  ibanLast4: z
    .string()
    .toUpperCase()
    .regex(/^[0-9A-Z]{4}$/, 'Enter only the last 4 characters')
    .nullable(),
  openingBalance: signedMoney,
  openingBalanceDate: isoDate,
};

export const createAccountSchema = z
  .object({
    accountName: fields.accountName,
    accountType: z.enum(ACCOUNT_TYPES),
    bankName: fields.bankName.optional(),
    accountNumberLast4: fields.accountNumberLast4.optional(),
    ibanLast4: fields.ibanLast4.optional(),
    openingBalance: fields.openingBalance.optional(),
    openingBalanceDate: fields.openingBalanceDate.optional(),
  })
  .strict();

export const updateAccountSchema = z
  .object({
    accountName: fields.accountName.optional(),
    bankName: fields.bankName.optional(),
    accountNumberLast4: fields.accountNumberLast4.optional(),
    ibanLast4: fields.ibanLast4.optional(),
    openingBalance: fields.openingBalance.optional(),
    openingBalanceDate: fields.openingBalanceDate.optional(),
    status: z.enum(['active', 'inactive']).optional(),
  })
  .strict()
  .refine((v) => Object.keys(v).length > 0, 'Nothing to update');

export const listAccountsSchema = z
  .object({
    status: z.enum(['active', 'inactive', 'all']).default('active'),
    accountType: z.enum(ACCOUNT_TYPES).optional(),
  })
  .strict();

export type CreateAccountInput = z.infer<typeof createAccountSchema>;
export type UpdateAccountInput = z.infer<typeof updateAccountSchema>;
export type ListAccountsQuery = z.infer<typeof listAccountsSchema>;
