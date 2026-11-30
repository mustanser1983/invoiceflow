import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { and, asc, count, eq, sql } from 'drizzle-orm';
import { randomUUID } from 'node:crypto';
import { bankAccounts, bankTransactions } from '../../infrastructure/db/schema/index.js';
import type { Tx } from '../../infrastructure/db/transaction-manager.js';
import { ctx, currentTenant } from '../../common/context/request-context.js';
import { isUniqueViolation } from '../../common/pg-errors.js';
import { AuditService } from '../audit/audit.service.js';
import { loadTenantSalesContext } from '../sales/document-builder.js';
import { todayIn } from '../sales/dates.js';
import type { CreateAccountInput, ListAccountsQuery, UpdateAccountInput } from './banking.dto.js';

export type AccountView = Omit<typeof bankAccounts.$inferSelect, 'tenantId'> & {
  /** Opening balance + Σ(direction × amount) of all transactions (BNK-005). Never stored. */
  balance: string;
};

// The outer columns are written with their table name on purpose: Drizzle renders column
// references unqualified in a single-table select, and inside this subquery an unqualified
// "id" would mean bank_transactions.id.
const balanceSql = sql<string>`(bank_accounts.opening_balance + coalesce((
  SELECT sum(bt.direction * bt.amount) FROM bank_transactions bt
  WHERE bt.tenant_id = bank_accounts.tenant_id AND bt.bank_account_id = bank_accounts.id
), 0))::numeric(19,4)::text`;

const notFound = () =>
  new NotFoundException({ code: 'NOT_FOUND', message: 'Bank or cash account not found' });

/**
 * Loads an active account for posting and checks it suits the payment method: cash payments go
 * to cash accounts, everything else to bank accounts. Shared with receipts (and later payments).
 */
export async function loadPostingAccount(
  tx: Tx,
  tenantId: string,
  accountId: string,
  paymentMethod: string,
) {
  const [account] = await tx
    .select()
    .from(bankAccounts)
    .where(and(eq(bankAccounts.tenantId, tenantId), eq(bankAccounts.id, accountId)))
    .limit(1);
  const fail = (message: string) =>
    new BadRequestException({
      code: 'VALIDATION_ERROR',
      message,
      details: [{ field: 'bankAccountId', message }],
    });
  if (!account) throw fail('Bank or cash account not found');
  if (account.status !== 'active') throw fail('This account is inactive');
  if ((paymentMethod === 'cash') !== (account.accountType === 'cash')) {
    throw fail(
      paymentMethod === 'cash'
        ? 'Cash payments go to a cash account'
        : 'Choose a bank account for this payment method',
    );
  }
  return account;
}

/** Bank and cash accounts: BNK-001, BNK-005 (S5-1; full banking in Sprint 7). */
@Injectable()
export class BankingService {
  constructor(private readonly audit: AuditService) {}

  async list(query: ListAccountsQuery): Promise<AccountView[]> {
    const rows = await ctx()
      .tx.select({ account: bankAccounts, balance: balanceSql })
      .from(bankAccounts)
      .where(
        and(
          eq(bankAccounts.tenantId, currentTenant().id),
          query.status === 'all' ? undefined : eq(bankAccounts.status, query.status),
          query.accountType ? eq(bankAccounts.accountType, query.accountType) : undefined,
        ),
      )
      .orderBy(asc(bankAccounts.accountType), asc(bankAccounts.accountName));
    return rows.map((r) => toView(r.account, r.balance));
  }

  async get(id: string): Promise<AccountView> {
    const [row] = await ctx()
      .tx.select({ account: bankAccounts, balance: balanceSql })
      .from(bankAccounts)
      .where(and(eq(bankAccounts.tenantId, currentTenant().id), eq(bankAccounts.id, id)))
      .limit(1);
    if (!row) throw notFound();
    return toView(row.account, row.balance);
  }

  async create(input: CreateAccountInput): Promise<AccountView> {
    const { tx } = ctx();
    const tenantId = currentTenant().id;
    const timezone = (await loadTenantSalesContext(tx, tenantId)).timezone;
    const id = randomUUID();
    try {
      await tx.insert(bankAccounts).values({
        id,
        tenantId,
        accountName: input.accountName,
        accountType: input.accountType,
        bankName: input.bankName ?? null,
        accountNumberLast4: input.accountNumberLast4 ?? null,
        ibanLast4: input.ibanLast4 ?? null,
        openingBalance: input.openingBalance ?? '0',
        openingBalanceDate: input.openingBalanceDate ?? todayIn(timezone),
      });
    } catch (err) {
      throw mapNameConflict(err);
    }
    const created = await this.get(id);
    await this.audit.record({
      action: 'bank_account.created',
      entityType: 'bank_account',
      entityId: id,
      entityRef: created.accountName,
      after: { ...created },
    });
    return created;
  }

  /** The opening balance is fixed once the account has transactions. */
  async update(id: string, request: UpdateAccountInput): Promise<AccountView> {
    const { tx } = ctx();
    const tenantId = currentTenant().id;
    const { confirmNonZeroBalance, ...input } = request;
    const before = await this.get(id);
    if (
      input.status === 'inactive' &&
      before.status === 'active' &&
      !/^-?0(\.0+)?$/.test(before.balance) &&
      !confirmNonZeroBalance
    ) {
      throw new ConflictException({
        code: 'ACCOUNT_HAS_BALANCE',
        message: `This account still holds ${before.balance}. Confirm to deactivate it anyway.`,
      });
    }
    if (input.openingBalance !== undefined || input.openingBalanceDate !== undefined) {
      const [{ n } = { n: 0 }] = await tx
        .select({ n: count() })
        .from(bankTransactions)
        .where(
          and(eq(bankTransactions.tenantId, tenantId), eq(bankTransactions.bankAccountId, id)),
        );
      if (n > 0) {
        throw new ConflictException({
          code: 'INVALID_STATE_TRANSITION',
          message: 'The opening balance can’t change once the account has transactions',
        });
      }
    }
    try {
      await tx
        .update(bankAccounts)
        .set(input)
        .where(and(eq(bankAccounts.tenantId, tenantId), eq(bankAccounts.id, id)));
    } catch (err) {
      throw mapNameConflict(err);
    }
    const after = await this.get(id);
    const changed = Object.keys(input) as (keyof AccountView)[];
    await this.audit.record({
      action: 'bank_account.updated',
      entityType: 'bank_account',
      entityId: id,
      entityRef: after.accountName,
      before: Object.fromEntries(changed.map((k) => [k, before[k]])),
      after: Object.fromEntries(changed.map((k) => [k, after[k]])),
    });
    return after;
  }
}

function toView(row: typeof bankAccounts.$inferSelect, balance: string): AccountView {
  const { tenantId: _t, ...rest } = row;
  return { ...rest, balance };
}

function mapNameConflict(err: unknown): unknown {
  if (isUniqueViolation(err, 'bank_accounts_tenant_name_key')) {
    return new ConflictException({
      code: 'DUPLICATE',
      message: 'An account with this name already exists',
      details: [{ field: 'accountName', message: 'This name is already used' }],
    });
  }
  return err;
}
