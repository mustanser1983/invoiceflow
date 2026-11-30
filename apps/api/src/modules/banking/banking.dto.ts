import { z } from 'zod';
import { ACCOUNT_TYPES, BANK_TRANSACTION_TYPES } from '../../infrastructure/db/schema/index.js';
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
    /** S7-1: deactivating an account that still holds money needs explicit confirmation. */
    confirmNonZeroBalance: z.boolean().optional(),
  })
  .strict()
  .refine((v) => Object.keys(v).some((k) => k !== 'confirmNonZeroBalance'), 'Nothing to update');

export const listAccountsSchema = z
  .object({
    status: z.enum(['active', 'inactive', 'all']).default('active'),
    accountType: z.enum(ACCOUNT_TYPES).optional(),
  })
  .strict();

export type CreateAccountInput = z.infer<typeof createAccountSchema>;
export type UpdateAccountInput = z.infer<typeof updateAccountSchema>;
export type ListAccountsQuery = z.infer<typeof listAccountsSchema>;

const positiveAmount = z
  .string()
  .trim()
  .regex(/^\d{1,15}(\.\d{1,2})?$/, 'Enter an amount with at most 2 decimals')
  .refine((v) => Number(v) > 0, 'Must be greater than zero');

/** BNK-002: money in or out that isn't a receipt, payment or expense (e.g. owner top-up). */
export const createBankTransactionSchema = z
  .object({
    bankAccountId: z.string().uuid('Choose an account'),
    type: z.enum(['deposit', 'withdrawal']),
    transactionDate: isoDate.optional(),
    amount: positiveAmount,
    reference: z.string().trim().max(100).nullable().optional(),
    description: z.string().trim().min(2, 'Say what this was for').max(300),
  })
  .strict();

export const reverseSchema = z
  .object({ reason: z.string().trim().min(3, 'Give a reason').max(500) })
  .strict();

export const createTransferSchema = z
  .object({
    sourceAccountId: z.string().uuid('Choose the account the money leaves'),
    destinationAccountId: z.string().uuid('Choose the account the money goes to'),
    transferDate: isoDate.optional(),
    amount: positiveAmount,
    reference: z.string().trim().max(100).nullable().optional(),
    description: z.string().trim().max(300).nullable().optional(),
  })
  .strict()
  .refine((v) => v.sourceAccountId !== v.destinationAccountId, {
    message: 'Choose two different accounts',
    path: ['destinationAccountId'],
  });

export const listTransactionsSchema = z
  .object({
    page: z.coerce.number().int().min(1).default(1),
    pageSize: z.coerce.number().int().min(1).max(100).default(50),
    from: isoDate.optional(),
    to: isoDate.optional(),
  })
  .strict()
  .refine((v) => !v.from || !v.to || v.from <= v.to, {
    message: '"from" must be on or before "to"',
    path: ['from'],
  });

export const listAllTransactionsSchema = z
  .object({
    page: z.coerce.number().int().min(1).default(1),
    pageSize: z.coerce.number().int().min(1).max(100).default(50),
    bankAccountId: z.string().uuid().optional(),
    type: z.enum(BANK_TRANSACTION_TYPES).optional(),
    search: z.string().trim().max(100).optional(),
    from: isoDate.optional(),
    to: isoDate.optional(),
  })
  .strict();

export const listTransfersSchema = z
  .object({
    page: z.coerce.number().int().min(1).default(1),
    pageSize: z.coerce.number().int().min(1).max(100).default(25),
    status: z.enum(['posted', 'void', 'all']).default('posted'),
    from: isoDate.optional(),
    to: isoDate.optional(),
  })
  .strict();

export type CreateBankTransactionInput = z.infer<typeof createBankTransactionSchema>;
export type ReverseInput = z.infer<typeof reverseSchema>;
export type CreateTransferInput = z.infer<typeof createTransferSchema>;
export type ListTransactionsQuery = z.infer<typeof listTransactionsSchema>;
export type ListAllTransactionsQuery = z.infer<typeof listAllTransactionsSchema>;
export type ListTransfersQuery = z.infer<typeof listTransfersSchema>;
