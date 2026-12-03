import { Injectable } from '@nestjs/common';
import { eq, sql, type SQL } from 'drizzle-orm';
import { ctx, currentTenant } from '../../common/context/request-context.js';
import { fmt, m, sum } from '../../common/money.js';
import { likePattern } from '../../common/pagination.js';
import {
  AGEING_BUCKETS,
  ageingBucket,
  type AgeingBucket,
} from '../receivables/receivables.service.js';
import { loadTenantSalesContext } from '../sales/document-builder.js';
import { todayIn } from '../sales/dates.js';
import { tenantTaxSettings } from '../../infrastructure/db/schema/index.js';
import { dashboardRange, monthRange, vatPeriods } from './periods.js';
import type {
  AgeingReportQuery,
  BankReportQuery,
  CollectionsReportQuery,
  DashboardQuery,
  ExpensesReportQuery,
  ProfitLossQuery,
  PurchasesReportQuery,
  QuotationsReportQuery,
  SalesReportQuery,
  VatPeriodsQuery,
  VatReportQuery,
  VatTransactionsQuery,
} from './reports.dto.js';

/**
 * Reports (RPT-001 – RPT-013, VAT-007). Every query runs in the request transaction as the RLS-
 * restricted role, so a report can only ever see the current business's data. Reports read
 * posted documents only (DSH-003): drafts, cancelled invoices and void documents are excluded.
 */

export type ColumnType = 'text' | 'date' | 'money' | 'number';
export interface Column {
  key: string;
  header: string;
  type: ColumnType;
}

export interface Report<R = Record<string, unknown>> {
  title: string;
  from?: string;
  to?: string;
  asOf?: string;
  /** Shown under the title, e.g. that the P&L is a management estimate. */
  basis?: string;
  columns: Column[];
  rows: R[];
  totals?: Record<string, string>;
  pagination?: { page: number; pageSize: number; total: number; totalPages: number };
}

/** Exports and JSON share one query; exports take every row up to this cap. */
export const EXPORT_ROW_LIMIT = 50_000;

const col = (key: string, header: string, type: ColumnType = 'text'): Column => ({
  key,
  header,
  type,
});

type Range = { from: string; to: string };
type Paging = { page: number; pageSize: number; format: 'json' | 'xlsx' };

function money2(row: Record<string, unknown>, keys: string[]) {
  const out: Record<string, unknown> = { ...row };
  for (const k of keys) if (out[k] !== null && out[k] !== undefined) out[k] = fmt(String(out[k]));
  return out;
}

@Injectable()
export class ReportsService {
  private async q<T = Record<string, unknown>>(query: SQL): Promise<T[]> {
    const { rows } = await ctx().tx.execute(query);
    return rows as T[];
  }

  private async today(): Promise<string> {
    return todayIn((await loadTenantSalesContext(ctx().tx, currentTenant().id)).timezone);
  }

  /** Default range: the current calendar month (in the business's timezone). */
  private async range(q: { from?: string; to?: string }): Promise<Range> {
    const month = monthRange(await this.today());
    return { from: q.from ?? month.from, to: q.to ?? month.to };
  }

  private limit(p: Paging): SQL {
    return p.format === 'xlsx'
      ? sql`LIMIT ${EXPORT_ROW_LIMIT}`
      : sql`LIMIT ${p.pageSize} OFFSET ${(p.page - 1) * p.pageSize}`;
  }

  private pagination(p: Paging, total: number) {
    return p.format === 'xlsx'
      ? undefined
      : {
          page: p.page,
          pageSize: p.pageSize,
          total,
          totalPages: Math.max(1, Math.ceil(total / p.pageSize)),
        };
  }

  // ---------------------------------------------------------------- VAT (RPT-010, VAT-007)

  /** VAT-006: the business's VAT periods, most recent first. */
  async vatPeriods(query: VatPeriodsQuery) {
    const [settings] = await ctx()
      .tx.select({
        frequency: tenantTaxSettings.reportingFrequency,
        start: tenantTaxSettings.periodStartMonth,
      })
      .from(tenantTaxSettings)
      .where(eq(tenantTaxSettings.tenantId, currentTenant().id));
    return vatPeriods(settings!.frequency, settings!.start, await this.today(), query.count);
  }

  /**
   * Management VAT summary from posted VAT rows (never from document headers). Cancellations and
   * voids are negative rows, so they net out. Net payable = output VAT − recoverable input VAT;
   * negative means refundable. Not a statutory return (VAT-008).
   */
  async vatSummary(query: VatReportQuery) {
    const { from, to } = await this.range(query);
    const t = currentTenant().id;
    const groups = await this.q<{
      direction: string;
      treatment: string;
      taxable: string;
      tax: string;
      recoverable: string;
    }>(sql`
      SELECT direction, tax_treatment AS treatment,
             sum(taxable_amount)::text AS taxable, sum(tax_amount)::text AS tax,
             sum(recoverable_amount)::text AS recoverable
      FROM tax_transaction_lines
      WHERE tenant_id = ${t} AND transaction_date BETWEEN ${from} AND ${to}
      GROUP BY direction, tax_treatment`);
    const pick = (direction: string, treatment: string) =>
      groups.find((g) => g.direction === direction && g.treatment === treatment) ?? {
        taxable: '0',
        tax: '0',
        recoverable: '0',
      };
    const side = (direction: 'output' | 'input') => {
      const block = (treatment: string) => {
        const g = pick(direction, treatment);
        return { taxable: fmt(g.taxable), vat: fmt(g.tax), recoverable: fmt(g.recoverable) };
      };
      const all = groups.filter((g) => g.direction === direction);
      return {
        standardRated: block('standard'),
        zeroRated: block('zero_rated'),
        exempt: block('exempt'),
        outOfScope: block('out_of_scope'),
        reverseCharge: block('reverse_charge'),
        totalVat: fmt(sum(all.map((g) => g.tax))),
        totalRecoverable: fmt(sum(all.map((g) => g.recoverable))),
      };
    };
    const output = side('output');
    const input = side('input');
    const net = m(output.totalVat).minus(input.totalRecoverable);

    const byCode = await this.q(sql`
      SELECT l.direction, c.code AS tax_code, c.description, l.tax_treatment,
             sum(l.taxable_amount)::text AS taxable, sum(l.tax_amount)::text AS vat,
             sum(l.recoverable_amount)::text AS recoverable
      FROM tax_transaction_lines l JOIN tax_codes c ON c.id = l.tax_code_id
      WHERE l.tenant_id = ${t} AND l.transaction_date BETWEEN ${from} AND ${to}
      GROUP BY l.direction, c.code, c.description, l.tax_treatment
      ORDER BY l.direction DESC, c.code`);

    return {
      title: 'VAT summary',
      from,
      to,
      basis: 'Management summary from posted documents; not a VAT return filing.',
      output,
      input: { ...input, nonRecoverableVat: fmt(m(input.totalVat).minus(input.totalRecoverable)) },
      netVatPayable: fmt(net),
      position: net.isNegative() ? 'refundable' : 'payable',
      columns: [
        col('direction', 'Direction'),
        col('tax_code', 'Tax code'),
        col('description', 'Description'),
        col('tax_treatment', 'Treatment'),
        col('taxable', 'Taxable amount', 'money'),
        col('vat', 'VAT', 'money'),
        col('recoverable', 'Recoverable VAT', 'money'),
      ],
      rows: byCode.map((r) => money2(r, ['taxable', 'vat', 'recoverable'])),
      totals: { netVatPayable: fmt(net) },
    } satisfies Report & Record<string, unknown>;
  }

  /** Every posted VAT row with the document it came from. */
  async vatTransactions(query: VatTransactionsQuery): Promise<Report> {
    const { from, to } = await this.range(query);
    const where = sql.join(
      [
        sql`l.tenant_id = ${currentTenant().id}`,
        sql`l.transaction_date BETWEEN ${from} AND ${to}`,
        ...(query.direction ? [sql`l.direction = ${query.direction}`] : []),
        ...(query.taxCodeId ? [sql`l.tax_code_id = ${query.taxCodeId}`] : []),
      ],
      sql` AND `,
    );
    const base = sql`
      FROM tax_transaction_lines l
      JOIN tax_codes c ON c.id = l.tax_code_id
      LEFT JOIN invoices i ON l.source_type = 'invoice' AND i.id = l.source_id
      LEFT JOIN purchase_bills b ON l.source_type = 'purchase_bill' AND b.id = l.source_id
      LEFT JOIN expenses e ON l.source_type = 'expense' AND e.id = l.source_id
      WHERE ${where}`;
    const [totals] = await this.q<{
      n: string;
      taxable: string;
      vat: string;
      recoverable: string;
    }>(sql`
      SELECT count(*)::text AS n, coalesce(sum(l.taxable_amount), 0)::text AS taxable,
             coalesce(sum(l.tax_amount), 0)::text AS vat, coalesce(sum(l.recoverable_amount), 0)::text AS recoverable ${base}`);
    const rows = await this.q(sql`
      SELECT l.transaction_date::text AS date, l.direction, l.source_type,
             coalesce(i.invoice_number, b.internal_reference, e.expense_number) AS reference,
             c.code AS tax_code, l.tax_treatment, l.tax_rate::text AS rate,
             l.taxable_amount::text AS taxable, l.tax_amount::text AS vat,
             l.recoverable_amount::text AS recoverable, l.is_reversal
      ${base}
      ORDER BY l.transaction_date, l.created_at, l.id ${this.limit(query)}`);
    return {
      title: 'VAT transactions',
      from,
      to,
      columns: [
        col('date', 'Date', 'date'),
        col('direction', 'Direction'),
        col('source_type', 'Document type'),
        col('reference', 'Reference'),
        col('tax_code', 'Tax code'),
        col('tax_treatment', 'Treatment'),
        col('rate', 'Rate %', 'number'),
        col('taxable', 'Taxable amount', 'money'),
        col('vat', 'VAT', 'money'),
        col('recoverable', 'Recoverable VAT', 'money'),
      ],
      rows: rows.map((r) => money2(r, ['taxable', 'vat', 'recoverable'])),
      totals: {
        taxable: fmt(totals!.taxable),
        vat: fmt(totals!.vat),
        recoverable: fmt(totals!.recoverable),
      },
      pagination: this.pagination(query, Number(totals!.n)),
    };
  }

  // ---------------------------------------------------------------- Sales side

  /** RPT-001: issued invoices (not cancelled, not opening balances) by invoice date. */
  async sales(query: SalesReportQuery): Promise<Report> {
    const { from, to } = await this.range(query);
    const conditions = [
      sql`i.tenant_id = ${currentTenant().id}`,
      sql`i.invoice_type = 'standard'`,
      sql`i.status IN ('issued','partially_paid','paid')`,
      sql`i.invoice_date BETWEEN ${from} AND ${to}`,
      ...(query.customerId ? [sql`i.customer_id = ${query.customerId}`] : []),
      ...(query.search
        ? [
            sql`(i.invoice_number ILIKE ${likePattern(query.search)} OR c.name ILIKE ${likePattern(query.search)})`,
          ]
        : []),
    ];
    const base = sql`FROM invoices i JOIN customers c ON c.id = i.customer_id WHERE ${sql.join(conditions, sql` AND `)}`;
    const order = {
      invoiceDate: sql`i.invoice_date, i.invoice_number`,
      '-invoiceDate': sql`i.invoice_date DESC, i.invoice_number DESC`,
      totalAmount: sql`i.total_amount, i.invoice_number`,
      '-totalAmount': sql`i.total_amount DESC, i.invoice_number`,
      invoiceNumber: sql`i.invoice_number`,
    }[query.sort];
    const [totals] = await this.q<Record<string, string>>(sql`
      SELECT count(*)::text AS n, coalesce(sum(i.taxable_total),0)::text AS taxable, coalesce(sum(i.tax_amount),0)::text AS vat,
             coalesce(sum(i.total_amount),0)::text AS total, coalesce(sum(i.amount_paid),0)::text AS paid,
             coalesce(sum(i.balance_due),0)::text AS balance ${base}`);
    const rows = await this.q(sql`
      SELECT i.invoice_number, i.invoice_date::text AS invoice_date, i.due_date::text AS due_date, c.name AS customer,
             i.status, i.taxable_total::text AS taxable, i.tax_amount::text AS vat, i.total_amount::text AS total,
             i.amount_paid::text AS paid, i.balance_due::text AS balance
      ${base} ORDER BY ${order} ${this.limit(query)}`);
    return {
      title: 'Sales',
      from,
      to,
      columns: [
        col('invoice_number', 'Invoice'),
        col('invoice_date', 'Date', 'date'),
        col('due_date', 'Due', 'date'),
        col('customer', 'Customer'),
        col('status', 'Status'),
        col('taxable', 'Net', 'money'),
        col('vat', 'VAT', 'money'),
        col('total', 'Total', 'money'),
        col('paid', 'Paid', 'money'),
        col('balance', 'Balance', 'money'),
      ],
      rows: rows.map((r) => money2(r, ['taxable', 'vat', 'total', 'paid', 'balance'])),
      totals: {
        taxable: fmt(totals!.taxable!),
        vat: fmt(totals!.vat!),
        total: fmt(totals!.total!),
        paid: fmt(totals!.paid!),
        balance: fmt(totals!.balance!),
      },
      pagination: this.pagination(query, Number(totals!.n)),
    };
  }

  /** RPT-002: quotations by date; a sent quotation past its expiry date shows as expired. */
  async quotations(query: QuotationsReportQuery): Promise<Report> {
    const { from, to } = await this.range(query);
    const today = await this.today();
    const status = sql`CASE WHEN q.status = 'sent' AND q.expiry_date < ${today} THEN 'expired' ELSE q.status END`;
    const conditions = [
      sql`q.tenant_id = ${currentTenant().id}`,
      sql`q.quotation_date BETWEEN ${from} AND ${to}`,
      ...(query.customerId ? [sql`q.customer_id = ${query.customerId}`] : []),
      ...(query.status ? [sql`${status} = ${query.status}`] : []),
    ];
    const base = sql`FROM quotations q JOIN customers c ON c.id = q.customer_id WHERE ${sql.join(conditions, sql` AND `)}`;
    const [totals] = await this.q<Record<string, string>>(
      sql`SELECT count(*)::text AS n, coalesce(sum(q.total_amount),0)::text AS total ${base}`,
    );
    const rows = await this.q(sql`
      SELECT coalesce(q.quotation_number, '(draft)') AS quotation_number, q.quotation_date::text AS quotation_date,
             q.expiry_date::text AS expiry_date, c.name AS customer, ${status} AS status, q.total_amount::text AS total
      ${base} ORDER BY q.quotation_date, q.created_at ${this.limit(query)}`);
    return {
      title: 'Quotations',
      from,
      to,
      columns: [
        col('quotation_number', 'Quotation'),
        col('quotation_date', 'Date', 'date'),
        col('expiry_date', 'Expires', 'date'),
        col('customer', 'Customer'),
        col('status', 'Status'),
        col('total', 'Total', 'money'),
      ],
      rows: rows.map((r) => money2(r, ['total'])),
      totals: { total: fmt(totals!.total!) },
      pagination: this.pagination(query, Number(totals!.n)),
    };
  }

  /** RPT-003: posted receipts by receipt date. */
  async collections(query: CollectionsReportQuery): Promise<Report> {
    const { from, to } = await this.range(query);
    const conditions = [
      sql`r.tenant_id = ${currentTenant().id}`,
      sql`r.status = 'posted'`,
      sql`r.receipt_date BETWEEN ${from} AND ${to}`,
      ...(query.customerId ? [sql`r.customer_id = ${query.customerId}`] : []),
      ...(query.paymentMethod ? [sql`r.payment_method = ${query.paymentMethod}`] : []),
    ];
    const base = sql`FROM receipts r JOIN customers c ON c.id = r.customer_id JOIN bank_accounts a ON a.id = r.bank_account_id
                     WHERE ${sql.join(conditions, sql` AND `)}`;
    const [totals] = await this.q<Record<string, string>>(sql`
      SELECT count(*)::text AS n, coalesce(sum(r.amount),0)::text AS amount, coalesce(sum(r.unallocated_amount),0)::text AS unallocated ${base}`);
    const rows = await this.q(sql`
      SELECT r.receipt_number, r.receipt_date::text AS receipt_date, c.name AS customer, r.payment_method,
             a.account_name AS account, r.reference, r.amount::text AS amount, r.unallocated_amount::text AS unallocated
      ${base} ORDER BY r.receipt_date, r.receipt_number ${this.limit(query)}`);
    return {
      title: 'Collections',
      from,
      to,
      columns: [
        col('receipt_number', 'Receipt'),
        col('receipt_date', 'Date', 'date'),
        col('customer', 'Customer'),
        col('payment_method', 'Method'),
        col('account', 'Account'),
        col('reference', 'Reference'),
        col('amount', 'Amount', 'money'),
        col('unallocated', 'Unallocated', 'money'),
      ],
      rows: rows.map((r) => money2(r, ['amount', 'unallocated'])),
      totals: { amount: fmt(totals!.amount!), unallocated: fmt(totals!.unallocated!) },
      pagination: this.pagination(query, Number(totals!.n)),
    };
  }

  /** RPT-004 / RPT-007: open documents per party in ageing buckets, as of a date. */
  private async ageing(
    kind: 'receivables' | 'payables',
    query: AgeingReportQuery,
  ): Promise<Report> {
    const asOf = query.asOf ?? (await this.today());
    const t = currentTenant().id;
    const docs =
      kind === 'receivables'
        ? await this.q<{
            party_id: string;
            party: string;
            code: string;
            due_date: string;
            balance: string;
          }>(sql`
            SELECT c.id AS party_id, c.name AS party, c.customer_code AS code, i.due_date::text AS due_date, i.balance_due::text AS balance
            FROM invoices i JOIN customers c ON c.id = i.customer_id
            WHERE i.tenant_id = ${t} AND i.status IN ('issued','partially_paid') AND i.invoice_date <= ${asOf}`)
        : await this.q<{
            party_id: string;
            party: string;
            code: string;
            due_date: string;
            balance: string;
          }>(sql`
            SELECT s.id AS party_id, s.name AS party, s.supplier_code AS code, b.due_date::text AS due_date, b.balance_due::text AS balance
            FROM purchase_bills b JOIN suppliers s ON s.id = b.supplier_id
            WHERE b.tenant_id = ${t} AND b.status IN ('posted','partially_paid') AND b.bill_date <= ${asOf}`);
    const credits =
      kind === 'receivables'
        ? await this.q<{ party_id: string; credit: string }>(sql`
            SELECT customer_id AS party_id, sum(unallocated_amount)::text AS credit FROM receipts
            WHERE tenant_id = ${t} AND status = 'posted' AND unallocated_amount > 0 GROUP BY customer_id`)
        : await this.q<{ party_id: string; credit: string }>(sql`
            SELECT supplier_id AS party_id, sum(unallocated_amount)::text AS credit FROM supplier_payments
            WHERE tenant_id = ${t} AND status = 'posted' AND unallocated_amount > 0 GROUP BY supplier_id`);

    const parties = new Map<
      string,
      { party: string; code: string; buckets: Record<AgeingBucket, ReturnType<typeof m>> }
    >();
    const days = (due: string) =>
      Math.round((Date.parse(`${asOf}T00:00:00Z`) - Date.parse(`${due}T00:00:00Z`)) / 86_400_000);
    for (const d of docs) {
      const entry = parties.get(d.party_id) ?? {
        party: d.party,
        code: d.code,
        buckets: Object.fromEntries(AGEING_BUCKETS.map((b) => [b, m(0)])) as Record<
          AgeingBucket,
          ReturnType<typeof m>
        >,
      };
      const bucket = ageingBucket(Math.max(0, days(d.due_date)));
      entry.buckets[bucket] = entry.buckets[bucket].plus(d.balance);
      parties.set(d.party_id, entry);
    }
    const creditBy = new Map(credits.map((c) => [c.party_id, c.credit]));
    const rows = [...parties.entries()]
      .map(([id, p]) => {
        const total = sum(Object.values(p.buckets));
        const credit = m(creditBy.get(id) ?? '0');
        return {
          party_id: id,
          code: p.code,
          party: p.party,
          ...Object.fromEntries(AGEING_BUCKETS.map((b) => [b, fmt(p.buckets[b])])),
          total: fmt(total),
          unallocated: fmt(credit),
          net: fmt(total.minus(credit)),
        };
      })
      .sort((a, b) => a.party.localeCompare(b.party));
    const totals = Object.fromEntries(
      [...AGEING_BUCKETS, 'total', 'unallocated', 'net'].map((k) => [
        k,
        fmt(sum(rows.map((r) => (r as Record<string, string>)[k]!))),
      ]),
    );
    const label = kind === 'receivables' ? 'Customer' : 'Supplier';
    return {
      title: kind === 'receivables' ? 'Outstanding receivables' : 'Outstanding payables',
      asOf,
      columns: [
        col('code', 'Code'),
        col('party', label),
        col('current', 'Not yet due', 'money'),
        col('days1to30', '1–30 days', 'money'),
        col('days31to60', '31–60 days', 'money'),
        col('days61to90', '61–90 days', 'money'),
        col('days90plus', 'Over 90 days', 'money'),
        col('total', 'Total due', 'money'),
        col(
          'unallocated',
          kind === 'receivables' ? 'Unapplied receipts' : 'Unapplied payments',
          'money',
        ),
        col('net', 'Net balance', 'money'),
      ],
      rows,
      totals,
    };
  }

  receivables(query: AgeingReportQuery) {
    return this.ageing('receivables', query);
  }

  payables(query: AgeingReportQuery) {
    return this.ageing('payables', query);
  }

  // ---------------------------------------------------------------- Purchase side

  /** RPT-005: posted bills (not opening balances, not void) by bill date. */
  async purchases(query: PurchasesReportQuery): Promise<Report> {
    const { from, to } = await this.range(query);
    const conditions = [
      sql`b.tenant_id = ${currentTenant().id}`,
      sql`b.bill_type = 'standard'`,
      sql`b.status IN ('posted','partially_paid','paid')`,
      sql`b.bill_date BETWEEN ${from} AND ${to}`,
      ...(query.supplierId ? [sql`b.supplier_id = ${query.supplierId}`] : []),
      ...(query.categoryId
        ? [
            sql`EXISTS (SELECT 1 FROM purchase_items pi WHERE pi.purchase_bill_id = b.id AND pi.expense_category_id = ${query.categoryId})`,
          ]
        : []),
      ...(query.search
        ? [
            sql`(b.internal_reference ILIKE ${likePattern(query.search)} OR b.supplier_invoice_number ILIKE ${likePattern(query.search)} OR s.name ILIKE ${likePattern(query.search)})`,
          ]
        : []),
    ];
    const base = sql`FROM purchase_bills b JOIN suppliers s ON s.id = b.supplier_id WHERE ${sql.join(conditions, sql` AND `)}`;
    const [totals] = await this.q<Record<string, string>>(sql`
      SELECT count(*)::text AS n, coalesce(sum(b.taxable_total),0)::text AS taxable, coalesce(sum(b.tax_amount),0)::text AS vat,
             coalesce(sum(b.recoverable_tax),0)::text AS recoverable, coalesce(sum(b.total_amount),0)::text AS total,
             coalesce(sum(b.balance_due),0)::text AS balance ${base}`);
    const rows = await this.q(sql`
      SELECT b.internal_reference, b.supplier_invoice_number, b.bill_date::text AS bill_date, b.due_date::text AS due_date,
             s.name AS supplier, b.status, b.taxable_total::text AS taxable, b.tax_amount::text AS vat,
             b.recoverable_tax::text AS recoverable, b.total_amount::text AS total, b.balance_due::text AS balance
      ${base} ORDER BY b.bill_date, b.internal_reference ${this.limit(query)}`);
    return {
      title: 'Purchases',
      from,
      to,
      columns: [
        col('internal_reference', 'Reference'),
        col('supplier_invoice_number', 'Supplier invoice'),
        col('bill_date', 'Date', 'date'),
        col('due_date', 'Due', 'date'),
        col('supplier', 'Supplier'),
        col('status', 'Status'),
        col('taxable', 'Net', 'money'),
        col('vat', 'VAT', 'money'),
        col('recoverable', 'Recoverable VAT', 'money'),
        col('total', 'Total', 'money'),
        col('balance', 'Balance', 'money'),
      ],
      rows: rows.map((r) => money2(r, ['taxable', 'vat', 'recoverable', 'total', 'balance'])),
      totals: {
        taxable: fmt(totals!.taxable!),
        vat: fmt(totals!.vat!),
        recoverable: fmt(totals!.recoverable!),
        total: fmt(totals!.total!),
        balance: fmt(totals!.balance!),
      },
      pagination: this.pagination(query, Number(totals!.n)),
    };
  }

  /** RPT-006: posted expenses by date, with a per-category summary. */
  async expenses(query: ExpensesReportQuery) {
    const { from, to } = await this.range(query);
    const conditions = [
      sql`e.tenant_id = ${currentTenant().id}`,
      sql`e.status = 'posted'`,
      sql`e.expense_date BETWEEN ${from} AND ${to}`,
      ...(query.categoryId ? [sql`e.category_id = ${query.categoryId}`] : []),
    ];
    const base = sql`FROM expenses e JOIN expense_categories k ON k.id = e.category_id JOIN bank_accounts a ON a.id = e.bank_account_id
                     WHERE ${sql.join(conditions, sql` AND `)}`;
    const [totals] = await this.q<Record<string, string>>(sql`
      SELECT count(*)::text AS n, coalesce(sum(e.amount),0)::text AS net, coalesce(sum(e.tax_amount),0)::text AS vat,
             coalesce(sum(e.total_amount),0)::text AS total ${base}`);
    const byCategory = await this.q(sql`
      SELECT k.name AS category, sum(e.amount)::text AS net, sum(e.tax_amount)::text AS vat, sum(e.total_amount)::text AS total
      ${base} GROUP BY k.name ORDER BY k.name`);
    const rows = await this.q(sql`
      SELECT e.expense_number, e.expense_date::text AS expense_date, k.name AS category, e.description,
             e.payment_method, a.account_name AS account, e.amount::text AS net, e.tax_amount::text AS vat,
             e.total_amount::text AS total
      ${base} ORDER BY e.expense_date, e.expense_number ${this.limit(query)}`);
    return {
      title: 'Expenses',
      from,
      to,
      columns: [
        col('expense_number', 'Expense'),
        col('expense_date', 'Date', 'date'),
        col('category', 'Category'),
        col('description', 'Description'),
        col('payment_method', 'Method'),
        col('account', 'Account'),
        col('net', 'Net', 'money'),
        col('vat', 'VAT', 'money'),
        col('total', 'Total', 'money'),
      ],
      rows: rows.map((r) => money2(r, ['net', 'vat', 'total'])),
      byCategory: byCategory.map((r) => money2(r, ['net', 'vat', 'total'])),
      totals: { net: fmt(totals!.net!), vat: fmt(totals!.vat!), total: fmt(totals!.total!) },
      pagination: this.pagination(query, Number(totals!.n)),
    } satisfies Report & Record<string, unknown>;
  }

  // ---------------------------------------------------------------- Banking (RPT-008, RPT-009)

  /** Opening, money in, money out and closing per account for the range. */
  async bank(query: BankReportQuery): Promise<Report> {
    const { from, to } = await this.range(query);
    const rows = await this.q<Record<string, string>>(sql`
      SELECT a.account_name AS account, a.account_type, a.status,
        (a.opening_balance + coalesce(sum(t.direction * t.amount) FILTER (WHERE t.transaction_date < ${from}), 0))::text AS opening,
        coalesce(sum(t.amount) FILTER (WHERE t.direction = 1 AND t.transaction_date BETWEEN ${from} AND ${to}), 0)::text AS money_in,
        coalesce(sum(t.amount) FILTER (WHERE t.direction = -1 AND t.transaction_date BETWEEN ${from} AND ${to}), 0)::text AS money_out,
        (a.opening_balance + coalesce(sum(t.direction * t.amount) FILTER (WHERE t.transaction_date <= ${to}), 0))::text AS closing
      FROM bank_accounts a
      LEFT JOIN bank_transactions t ON t.tenant_id = a.tenant_id AND t.bank_account_id = a.id
      WHERE a.tenant_id = ${currentTenant().id} ${query.accountType ? sql`AND a.account_type = ${query.accountType}` : sql``}
      GROUP BY a.id ORDER BY a.account_type, a.account_name`);
    const money = rows.map(
      (r) => money2(r, ['opening', 'money_in', 'money_out', 'closing']) as Record<string, string>,
    );
    return {
      title:
        query.accountType === 'cash'
          ? 'Cash'
          : query.accountType === 'bank'
            ? 'Bank'
            : 'Bank and cash',
      from,
      to,
      columns: [
        col('account', 'Account'),
        col('account_type', 'Type'),
        col('opening', 'Opening balance', 'money'),
        col('money_in', 'Money in', 'money'),
        col('money_out', 'Money out', 'money'),
        col('closing', 'Closing balance', 'money'),
      ],
      rows: money,
      totals: Object.fromEntries(
        ['opening', 'money_in', 'money_out', 'closing'].map((k) => [
          k,
          fmt(sum(money.map((r) => r[k]!))),
        ]),
      ),
    };
  }

  // ---------------------------------------------------------------- Management P&L (RPT-011)

  /**
   * Management estimate (ACCOUNTING_RULES.md §7), not a statutory P&L:
   * income = issued invoices net of VAT; costs = posted bill lines and posted expenses net of VAT,
   * plus VAT that can't be reclaimed. Opening balances, drafts, cancelled and void documents are
   * excluded. Costs are grouped by expense category and its type.
   */
  async profitLoss(query: ProfitLossQuery) {
    const { from, to } = await this.range(query);
    const t = currentTenant().id;
    const [income] = await this.q<{ sales: string }>(sql`
      SELECT coalesce(sum(taxable_total), 0)::text AS sales FROM invoices
      WHERE tenant_id = ${t} AND invoice_type = 'standard' AND status IN ('issued','partially_paid','paid')
        AND invoice_date BETWEEN ${from} AND ${to}`);
    const costs = await this.q<{ category: string; category_type: string; amount: string }>(sql`
      SELECT category, category_type, sum(amount)::text AS amount FROM (
        SELECT coalesce(k.name, 'Purchases (uncategorised)') AS category,
               coalesce(k.category_type, 'cost_of_sales') AS category_type,
               pi.taxable_amount + CASE WHEN pi.is_recoverable THEN 0 ELSE pi.tax_amount END AS amount
        FROM purchase_items pi
        JOIN purchase_bills b ON b.id = pi.purchase_bill_id
        LEFT JOIN expense_categories k ON k.id = pi.expense_category_id
        WHERE b.tenant_id = ${t} AND b.bill_type = 'standard' AND b.status IN ('posted','partially_paid','paid')
          AND b.bill_date BETWEEN ${from} AND ${to}
        UNION ALL
        SELECT k.name, k.category_type,
               e.amount + CASE WHEN e.is_recoverable THEN 0 ELSE e.tax_amount END
        FROM expenses e JOIN expense_categories k ON k.id = e.category_id
        WHERE e.tenant_id = ${t} AND e.status = 'posted' AND e.expense_date BETWEEN ${from} AND ${to}
      ) c GROUP BY category, category_type ORDER BY category_type, category`);

    const section = (type: string) => {
      const lines = costs
        .filter((c) => c.category_type === type)
        .map((c) => ({ category: c.category, amount: fmt(c.amount) }));
      return { lines, total: fmt(sum(lines.map((l) => l.amount))) };
    };
    const sales = m(income!.sales);
    const costOfSales = section('cost_of_sales');
    const operating = section('operating');
    const other = section('other');
    const gross = sales.minus(costOfSales.total);
    const net = gross.minus(operating.total).minus(other.total);

    const rows = [
      { section: 'Income', line: 'Sales', amount: fmt(sales) },
      ...costOfSales.lines.map((l) => ({
        section: 'Cost of sales',
        line: l.category,
        amount: l.amount,
      })),
      { section: 'Gross profit', line: '', amount: fmt(gross) },
      ...operating.lines.map((l) => ({
        section: 'Operating expenses',
        line: l.category,
        amount: l.amount,
      })),
      ...other.lines.map((l) => ({
        section: 'Other expenses',
        line: l.category,
        amount: l.amount,
      })),
      { section: 'Net profit (estimate)', line: '', amount: fmt(net) },
    ];
    return {
      title: 'Management profit and loss',
      from,
      to,
      basis:
        'Management estimate from recorded income and expenditure; not a statutory accrual-based profit (PRD §3.12).',
      income: { sales: fmt(sales) },
      costOfSales,
      grossProfit: fmt(gross),
      operatingExpenses: operating,
      otherExpenses: other,
      netProfit: fmt(net),
      columns: [col('section', 'Section'), col('line', 'Line'), col('amount', 'Amount', 'money')],
      rows,
      totals: { netProfit: fmt(net) },
    } satisfies Report & Record<string, unknown>;
  }

  // ---------------------------------------------------------------- Dashboard (DSH-001 – DSH-005)

  /**
   * Headline figures for a period, from posted documents only (DSH-003). Outstanding balances and
   * bank/cash balances are as at the end of the period. Each figure matches its detailed report.
   */
  async dashboard(query: DashboardQuery) {
    const today = await this.today();
    const { from, to } =
      query.period === 'custom'
        ? { from: query.from!, to: query.to! }
        : dashboardRange(query.period, today);
    const t = currentTenant().id;
    const [f] = await this.q<Record<string, string>>(sql`
      SELECT
        (SELECT coalesce(sum(taxable_total),0) FROM invoices WHERE tenant_id = ${t} AND invoice_type = 'standard'
           AND status IN ('issued','partially_paid','paid') AND invoice_date BETWEEN ${from} AND ${to})::text AS sales,
        (SELECT coalesce(sum(amount),0) FROM receipts WHERE tenant_id = ${t} AND status = 'posted'
           AND receipt_date BETWEEN ${from} AND ${to})::text AS collections,
        (SELECT coalesce(sum(balance_due),0) FROM invoices WHERE tenant_id = ${t}
           AND status IN ('issued','partially_paid') AND invoice_date <= ${to})::text AS receivables,
        (SELECT coalesce(sum(taxable_total),0) FROM purchase_bills WHERE tenant_id = ${t} AND bill_type = 'standard'
           AND status IN ('posted','partially_paid','paid') AND bill_date BETWEEN ${from} AND ${to})::text AS purchases,
        (SELECT coalesce(sum(amount),0) FROM expenses WHERE tenant_id = ${t} AND status = 'posted'
           AND expense_date BETWEEN ${from} AND ${to})::text AS expenses,
        (SELECT coalesce(sum(balance_due),0) FROM purchase_bills WHERE tenant_id = ${t}
           AND status IN ('posted','partially_paid') AND bill_date <= ${to})::text AS payables,
        (SELECT coalesce(sum(tax_amount),0) FROM tax_transaction_lines WHERE tenant_id = ${t} AND direction = 'output'
           AND transaction_date BETWEEN ${from} AND ${to})::text AS output_vat,
        (SELECT coalesce(sum(recoverable_amount),0) FROM tax_transaction_lines WHERE tenant_id = ${t} AND direction = 'input'
           AND transaction_date BETWEEN ${from} AND ${to})::text AS input_vat`);
    const balances = await this.q<{ account_type: string; balance: string }>(sql`
      SELECT a.account_type, sum(a.opening_balance + coalesce((
        SELECT sum(t.direction * t.amount) FROM bank_transactions t
        WHERE t.tenant_id = a.tenant_id AND t.bank_account_id = a.id AND t.transaction_date <= ${to}), 0))::text AS balance
      FROM bank_accounts a WHERE a.tenant_id = ${t} GROUP BY a.account_type`);
    const pl = await this.profitLoss({ from, to, format: 'json' });
    const balanceOf = (type: string) =>
      fmt(balances.find((b) => b.account_type === type)?.balance ?? '0');

    return {
      period: query.period,
      from,
      to,
      currency: 'AED',
      sales: fmt(f!.sales!),
      collections: fmt(f!.collections!),
      receivablesOutstanding: fmt(f!.receivables!),
      purchases: fmt(f!.purchases!),
      expenses: fmt(f!.expenses!),
      payablesOutstanding: fmt(f!.payables!),
      cashBalance: balanceOf('cash'),
      bankBalance: balanceOf('bank'),
      outputVat: fmt(f!.output_vat!),
      inputVat: fmt(f!.input_vat!),
      netVatPayable: fmt(m(f!.output_vat!).minus(f!.input_vat!)),
      estimatedProfit: pl.netProfit,
      /** DSH-004: the detailed report behind each figure. */
      links: {
        sales: `/reports/sales?from=${from}&to=${to}`,
        collections: `/reports/collections?from=${from}&to=${to}`,
        receivablesOutstanding: `/reports/receivables?asOf=${to}`,
        purchases: `/reports/purchases?from=${from}&to=${to}`,
        expenses: `/reports/expenses?from=${from}&to=${to}`,
        payablesOutstanding: `/reports/payables?asOf=${to}`,
        cashBalance: `/reports/cash?from=${from}&to=${to}`,
        bankBalance: `/reports/bank?from=${from}&to=${to}`,
        outputVat: `/reports/vat-summary?from=${from}&to=${to}`,
        estimatedProfit: `/reports/profit-loss?from=${from}&to=${to}`,
      },
    };
  }
}
