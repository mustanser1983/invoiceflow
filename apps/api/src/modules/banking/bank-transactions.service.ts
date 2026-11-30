import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { and, count, desc, eq, gte, ilike, lte, or, sql, type SQL } from 'drizzle-orm';
import { randomUUID } from 'node:crypto';
import {
  accountTransfers,
  bankAccounts,
  bankTransactions,
} from '../../infrastructure/db/schema/index.js';
import type { Tx } from '../../infrastructure/db/transaction-manager.js';
import { ctx, currentTenant, currentUser } from '../../common/context/request-context.js';
import { fmt, m } from '../../common/money.js';
import { likePattern, Paginated } from '../../common/pagination.js';
import { isUniqueViolation } from '../../common/pg-errors.js';
import { AuditService } from '../audit/audit.service.js';
import { allocateNumber } from '../numbering/numbering.js';
import { todayIn } from '../sales/dates.js';
import { loadTenantSalesContext } from '../sales/document-builder.js';
import type {
  CreateBankTransactionInput,
  CreateTransferInput,
  ListAllTransactionsQuery,
  ListTransactionsQuery,
  ListTransfersQuery,
  ReverseInput,
} from './banking.dto.js';

type TxnRow = typeof bankTransactions.$inferSelect;
export type TransactionView = Omit<TxnRow, 'tenantId'> & { accountName?: string };
export type TransferView = Omit<typeof accountTransfers.$inferSelect, 'tenantId'>;

export interface AccountTransactionsView {
  account: { id: string; accountName: string; accountType: string };
  from: string | null;
  to: string | null;
  /** Balance just before the first transaction in range. */
  openingBalance: string;
  /** Balance after the last transaction in range. */
  closingBalance: string;
  totalIn: string;
  totalOut: string;
  entries: (TransactionView & { balance: string })[];
}

const fieldError = (field: string, message: string) =>
  new BadRequestException({ code: 'VALIDATION_ERROR', message, details: [{ field, message }] });

/** Deposits, withdrawals, reversals, transfers and account histories: BNK-002 – BNK-007. */
@Injectable()
export class BankTransactionsService {
  constructor(private readonly audit: AuditService) {}

  /** BNK-002: a manual deposit (+1) or withdrawal (−1). */
  async create(input: CreateBankTransactionInput): Promise<TransactionView> {
    const { tx } = ctx();
    const tenantId = currentTenant().id;
    const account = await this.activeAccount(tx, tenantId, input.bankAccountId, 'bankAccountId');
    const date = input.transactionDate ?? (await this.today(tx, tenantId));
    const [row] = await tx
      .insert(bankTransactions)
      .values({
        tenantId,
        bankAccountId: account.id,
        transactionDate: date,
        transactionType: input.type,
        direction: input.type === 'deposit' ? 1 : -1,
        amount: input.amount,
        reference: input.reference ?? null,
        description: input.description,
        createdBy: currentUser().id,
      })
      .returning();
    await this.audit.record({
      action: `bank_transaction.${input.type}`,
      entityType: 'bank_transaction',
      entityId: row!.id,
      entityRef: account.accountName,
      after: {
        account: account.accountName,
        amount: input.amount,
        date,
        description: input.description,
      },
    });
    return strip(row!);
  }

  /**
   * Undoes a manual deposit or withdrawal with an opposite entry; entries are never edited or
   * deleted. Entries made by receipts, payments, expenses or transfers are reversed by voiding
   * that document instead. Each entry can be reversed once (unique source index).
   */
  async reverse(id: string, input: ReverseInput): Promise<TransactionView> {
    const { tx } = ctx();
    const tenantId = currentTenant().id;
    const [original] = await tx
      .select()
      .from(bankTransactions)
      .where(and(eq(bankTransactions.tenantId, tenantId), eq(bankTransactions.id, id)))
      .limit(1);
    if (!original)
      throw new NotFoundException({ code: 'NOT_FOUND', message: 'Bank transaction not found' });
    if (original.sourceType !== null || original.transactionType === 'reversal') {
      throw new ConflictException({
        code: 'INVALID_STATE_TRANSITION',
        message:
          'Only manual deposits and withdrawals can be reversed here. Void the original document instead.',
      });
    }
    const reversal = await this.insertReversal(tx, tenantId, original, input.reason).catch(
      (err: unknown) => {
        if (isUniqueViolation(err, 'bank_transactions_source_key')) {
          throw new ConflictException({
            code: 'INVALID_STATE_TRANSITION',
            message: 'This entry has already been reversed',
          });
        }
        throw err;
      },
    );
    await this.audit.record({
      action: 'bank_transaction.reversed',
      entityType: 'bank_transaction',
      entityId: id,
      reason: input.reason,
      after: { reversalId: reversal.id, amount: original.amount },
    });
    return strip(reversal);
  }

  /** BNK-003: moves money between two of the business's accounts; both sides post together. */
  async createTransfer(input: CreateTransferInput): Promise<TransferView> {
    const { tx } = ctx();
    const tenantId = currentTenant().id;
    const source = await this.activeAccount(tx, tenantId, input.sourceAccountId, 'sourceAccountId');
    const destination = await this.activeAccount(
      tx,
      tenantId,
      input.destinationAccountId,
      'destinationAccountId',
    );
    if (source.currencyCode !== destination.currencyCode) {
      throw fieldError('destinationAccountId', 'Both accounts must use the same currency');
    }
    const date = input.transferDate ?? (await this.today(tx, tenantId));
    const id = randomUUID();
    const transferNumber = await allocateNumber(tx, tenantId, 'transfer');
    const [transfer] = await tx
      .insert(accountTransfers)
      .values({
        id,
        tenantId,
        transferNumber,
        transferDate: date,
        sourceAccountId: source.id,
        destinationAccountId: destination.id,
        amount: input.amount,
        reference: input.reference ?? null,
        description: input.description ?? null,
        createdBy: currentUser().id,
      })
      .returning();
    const leg = {
      tenantId,
      transactionDate: date,
      amount: input.amount,
      reference: input.reference ?? transferNumber,
      sourceType: 'transfer',
      sourceId: id,
      createdBy: currentUser().id,
    };
    await tx.insert(bankTransactions).values([
      {
        ...leg,
        bankAccountId: source.id,
        transactionType: 'transfer_out',
        direction: -1,
        description: `Transfer ${transferNumber} to ${destination.accountName}`,
      },
      {
        ...leg,
        bankAccountId: destination.id,
        transactionType: 'transfer_in',
        direction: 1,
        description: `Transfer ${transferNumber} from ${source.accountName}`,
      },
    ]);
    await this.audit.record({
      action: 'bank_transfer.created',
      entityType: 'account_transfer',
      entityId: id,
      entityRef: transferNumber,
      after: { from: source.accountName, to: destination.accountName, amount: input.amount, date },
    });
    return stripTransfer(transfer!);
  }

  /** Voids a transfer by reversing both of its legs. */
  async voidTransfer(id: string, input: ReverseInput): Promise<TransferView> {
    const { tx } = ctx();
    const tenantId = currentTenant().id;
    const [transfer] = await tx
      .select()
      .from(accountTransfers)
      .where(and(eq(accountTransfers.tenantId, tenantId), eq(accountTransfers.id, id)))
      .for('update');
    if (!transfer)
      throw new NotFoundException({ code: 'NOT_FOUND', message: 'Transfer not found' });
    if (transfer.status === 'void') {
      throw new ConflictException({
        code: 'INVALID_STATE_TRANSITION',
        message: 'This transfer is already void',
      });
    }
    const legs = await tx
      .select()
      .from(bankTransactions)
      .where(
        and(
          eq(bankTransactions.tenantId, tenantId),
          eq(bankTransactions.sourceType, 'transfer'),
          eq(bankTransactions.sourceId, id),
        ),
      );
    for (const legRow of legs) await this.insertReversal(tx, tenantId, legRow, input.reason);
    const [voided] = await tx
      .update(accountTransfers)
      .set({
        status: 'void',
        voidedAt: sql`now()`,
        voidedBy: currentUser().id,
        voidReason: input.reason,
      })
      .where(eq(accountTransfers.id, id))
      .returning();
    await this.audit.record({
      action: 'bank_transfer.voided',
      entityType: 'account_transfer',
      entityId: id,
      entityRef: transfer.transferNumber,
      reason: input.reason,
      before: { status: 'posted' },
      after: { status: 'void' },
    });
    return stripTransfer(voided!);
  }

  async listTransfers(query: ListTransfersQuery): Promise<Paginated<TransferView>> {
    const { tx } = ctx();
    const filters: SQL[] = [eq(accountTransfers.tenantId, currentTenant().id)];
    if (query.status !== 'all') filters.push(eq(accountTransfers.status, query.status));
    if (query.from) filters.push(gte(accountTransfers.transferDate, query.from));
    if (query.to) filters.push(lte(accountTransfers.transferDate, query.to));
    const where = and(...filters);
    const [{ total } = { total: 0 }] = await tx
      .select({ total: count() })
      .from(accountTransfers)
      .where(where);
    const rows = await tx
      .select()
      .from(accountTransfers)
      .where(where)
      .orderBy(desc(accountTransfers.transferDate), desc(accountTransfers.createdAt))
      .limit(query.pageSize)
      .offset((query.page - 1) * query.pageSize);
    return Paginated.of(rows.map(stripTransfer), total, query.page, query.pageSize);
  }

  /** All money movements across accounts, newest first. */
  async listAll(query: ListAllTransactionsQuery): Promise<Paginated<TransactionView>> {
    const { tx } = ctx();
    const filters: SQL[] = [eq(bankTransactions.tenantId, currentTenant().id)];
    if (query.bankAccountId) filters.push(eq(bankTransactions.bankAccountId, query.bankAccountId));
    if (query.type) filters.push(eq(bankTransactions.transactionType, query.type));
    if (query.from) filters.push(gte(bankTransactions.transactionDate, query.from));
    if (query.to) filters.push(lte(bankTransactions.transactionDate, query.to));
    if (query.search) {
      const p = likePattern(query.search);
      filters.push(
        or(ilike(bankTransactions.reference, p), ilike(bankTransactions.description, p))!,
      );
    }
    const where = and(...filters);
    const [{ total } = { total: 0 }] = await tx
      .select({ total: count() })
      .from(bankTransactions)
      .where(where);
    const rows = await tx
      .select({ txn: bankTransactions, accountName: bankAccounts.accountName })
      .from(bankTransactions)
      .innerJoin(bankAccounts, eq(bankAccounts.id, bankTransactions.bankAccountId))
      .where(where)
      .orderBy(desc(bankTransactions.transactionDate), desc(bankTransactions.createdAt))
      .limit(query.pageSize)
      .offset((query.page - 1) * query.pageSize);
    return Paginated.of(
      rows.map((r) => ({ ...strip(r.txn), accountName: r.accountName })),
      total,
      query.page,
      query.pageSize,
    );
  }

  /**
   * BNK-006: one account's movements in date order with a running balance that is correct on
   * every page (computed with a window over the account's whole history).
   */
  async accountTransactions(
    accountId: string,
    query: ListTransactionsQuery,
  ): Promise<AccountTransactionsView & { pagination: Paginated<unknown>['meta'] }> {
    const { tx } = ctx();
    const tenantId = currentTenant().id;
    const [account] = await tx
      .select()
      .from(bankAccounts)
      .where(and(eq(bankAccounts.tenantId, tenantId), eq(bankAccounts.id, accountId)))
      .limit(1);
    if (!account)
      throw new NotFoundException({ code: 'NOT_FOUND', message: 'Bank or cash account not found' });

    const from = query.from ?? '0001-01-01';
    const to = query.to ?? '9999-12-31';
    const history = sql`
      SELECT bt.*, ${account.openingBalance}::numeric + sum(bt.direction * bt.amount)
               OVER (ORDER BY bt.transaction_date, bt.created_at, bt.id) AS running_balance
      FROM bank_transactions bt
      WHERE bt.tenant_id = ${tenantId} AND bt.bank_account_id = ${accountId}`;

    const { rows: totals } = await tx.execute<{
      before: string;
      total_in: string;
      total_out: string;
      n: string;
    }>(sql`
      SELECT
        coalesce(sum(direction * amount) FILTER (WHERE transaction_date < ${from}), 0)::text AS before,
        coalesce(sum(amount) FILTER (WHERE direction = 1 AND transaction_date BETWEEN ${from} AND ${to}), 0)::text AS total_in,
        coalesce(sum(amount) FILTER (WHERE direction = -1 AND transaction_date BETWEEN ${from} AND ${to}), 0)::text AS total_out,
        count(*) FILTER (WHERE transaction_date BETWEEN ${from} AND ${to})::text AS n
      FROM bank_transactions WHERE tenant_id = ${tenantId} AND bank_account_id = ${accountId}`);
    const t = totals[0]!;
    const openingBalance = m(account.openingBalance).plus(t.before);

    const { rows } = await tx.execute<Record<string, unknown>>(sql`
      SELECT h.*, h.transaction_date::text AS date_text FROM (${history}) h
      WHERE h.transaction_date BETWEEN ${from} AND ${to}
      ORDER BY h.transaction_date, h.created_at, h.id
      LIMIT ${query.pageSize} OFFSET ${(query.page - 1) * query.pageSize}`);

    const entries = rows.map((r) => ({
      id: r.id as string,
      bankAccountId: r.bank_account_id as string,
      transactionDate: r.date_text as string,
      transactionType: r.transaction_type as TxnRow['transactionType'],
      direction: Number(r.direction),
      amount: String(r.amount),
      reference: (r.reference as string | null) ?? null,
      description: (r.description as string | null) ?? null,
      sourceType: (r.source_type as string | null) ?? null,
      sourceId: (r.source_id as string | null) ?? null,
      reversesId: (r.reverses_id as string | null) ?? null,
      createdBy: r.created_by as string,
      createdAt: new Date(r.created_at as string),
      balance: fmt(String(r.running_balance)),
    }));
    return {
      account: {
        id: account.id,
        accountName: account.accountName,
        accountType: account.accountType,
      },
      from: query.from ?? null,
      to: query.to ?? null,
      openingBalance: fmt(openingBalance),
      closingBalance: fmt(openingBalance.plus(t.total_in).minus(t.total_out)),
      totalIn: fmt(t.total_in),
      totalOut: fmt(t.total_out),
      entries,
      pagination: Paginated.of(entries, Number(t.n), query.page, query.pageSize).meta,
    };
  }

  private async insertReversal(
    tx: Tx,
    tenantId: string,
    original: TxnRow,
    reason: string,
  ): Promise<TxnRow> {
    const [row] = await tx
      .insert(bankTransactions)
      .values({
        tenantId,
        bankAccountId: original.bankAccountId,
        transactionDate: await this.today(tx, tenantId),
        transactionType: 'reversal',
        direction: original.direction === 1 ? -1 : 1,
        amount: original.amount,
        reference: original.reference,
        description: `Reversal: ${reason}`,
        sourceType: 'bank_transaction',
        sourceId: original.id,
        reversesId: original.id,
        createdBy: currentUser().id,
      })
      .returning();
    return row!;
  }

  private async activeAccount(tx: Tx, tenantId: string, id: string, field: string) {
    const [account] = await tx
      .select()
      .from(bankAccounts)
      .where(and(eq(bankAccounts.tenantId, tenantId), eq(bankAccounts.id, id)))
      .limit(1);
    if (!account) throw fieldError(field, 'Bank or cash account not found');
    if (account.status !== 'active') throw fieldError(field, 'This account is inactive');
    return account;
  }

  private async today(tx: Tx, tenantId: string): Promise<string> {
    return todayIn((await loadTenantSalesContext(tx, tenantId)).timezone);
  }
}

function strip(row: TxnRow): TransactionView {
  const { tenantId: _t, ...rest } = row;
  return rest;
}

function stripTransfer(row: typeof accountTransfers.$inferSelect): TransferView {
  const { tenantId: _t, ...rest } = row;
  return rest;
}
