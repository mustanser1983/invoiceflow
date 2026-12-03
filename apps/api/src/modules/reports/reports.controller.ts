import { Controller, ForbiddenException, Get, Query, StreamableFile } from '@nestjs/common';
import { eq } from 'drizzle-orm';
import { RequirePermissions } from '../../common/context/decorators.js';
import { ctx, currentTenant } from '../../common/context/request-context.js';
import { ZodValidationPipe } from '../../common/zod-validation.pipe.js';
import { tenants } from '../../infrastructure/db/schema/index.js';
import {
  ageingReportSchema,
  bankReportSchema,
  collectionsReportSchema,
  dashboardSchema,
  expensesReportSchema,
  profitLossSchema,
  purchasesReportSchema,
  quotationsReportSchema,
  salesReportSchema,
  vatPeriodsSchema,
  vatReportSchema,
  vatTransactionsSchema,
  type AgeingReportQuery,
  type BankReportQuery,
  type CollectionsReportQuery,
  type DashboardQuery,
  type ExpensesReportQuery,
  type ProfitLossQuery,
  type PurchasesReportQuery,
  type QuotationsReportQuery,
  type SalesReportQuery,
  type VatPeriodsQuery,
  type VatReportQuery,
  type VatTransactionsQuery,
} from './reports.dto.js';
import { ReportsService, type Report } from './reports.service.js';
import { reportToXlsx } from './xlsx.js';

/**
 * Reports, tenant-scoped through X-Tenant-Id. Add `format=xlsx` to download an Excel file;
 * that also needs the `report.export` permission (RPT-101).
 */
@Controller('reports')
export class ReportsController {
  constructor(private readonly reports: ReportsService) {}

  /** Returns JSON, or the same report as an Excel file. */
  private async respond<T extends Report>(
    format: 'json' | 'xlsx',
    build: () => Promise<T>,
  ): Promise<T | StreamableFile> {
    if (format === 'json') return build();
    if (!currentTenant().permissions.has('report.export')) {
      throw new ForbiddenException({
        code: 'PERMISSION_DENIED',
        message: 'You do not have permission to export reports',
      });
    }
    const [tenant] = await ctx()
      .tx.select({ legalName: tenants.legalName, tradingName: tenants.tradingName })
      .from(tenants)
      .where(eq(tenants.id, currentTenant().id));
    return reportToXlsx(await build(), tenant?.tradingName ?? tenant?.legalName ?? '');
  }

  @Get('dashboard')
  @RequirePermissions('tenant.view')
  dashboard(@Query(new ZodValidationPipe(dashboardSchema)) q: DashboardQuery) {
    return this.reports.dashboard(q);
  }

  @Get('sales')
  @RequirePermissions('report.sales')
  sales(@Query(new ZodValidationPipe(salesReportSchema)) q: SalesReportQuery) {
    return this.respond(q.format, () => this.reports.sales(q));
  }

  @Get('quotations')
  @RequirePermissions('report.sales')
  quotations(@Query(new ZodValidationPipe(quotationsReportSchema)) q: QuotationsReportQuery) {
    return this.respond(q.format, () => this.reports.quotations(q));
  }

  @Get('collections')
  @RequirePermissions('report.sales')
  collections(@Query(new ZodValidationPipe(collectionsReportSchema)) q: CollectionsReportQuery) {
    return this.respond(q.format, () => this.reports.collections(q));
  }

  @Get('receivables')
  @RequirePermissions('report.sales')
  receivables(@Query(new ZodValidationPipe(ageingReportSchema)) q: AgeingReportQuery) {
    return this.respond(q.format, () => this.reports.receivables(q));
  }

  @Get('purchases')
  @RequirePermissions('report.purchases')
  purchases(@Query(new ZodValidationPipe(purchasesReportSchema)) q: PurchasesReportQuery) {
    return this.respond(q.format, () => this.reports.purchases(q));
  }

  @Get('expenses')
  @RequirePermissions('report.purchases')
  expenses(@Query(new ZodValidationPipe(expensesReportSchema)) q: ExpensesReportQuery) {
    return this.respond(q.format, () => this.reports.expenses(q));
  }

  @Get('payables')
  @RequirePermissions('report.purchases')
  payables(@Query(new ZodValidationPipe(ageingReportSchema)) q: AgeingReportQuery) {
    return this.respond(q.format, () => this.reports.payables(q));
  }

  @Get('bank')
  @RequirePermissions('report.banking')
  bank(@Query(new ZodValidationPipe(bankReportSchema)) q: BankReportQuery) {
    return this.respond(q.format, () =>
      this.reports.bank({ ...q, accountType: q.accountType ?? 'bank' }),
    );
  }

  @Get('cash')
  @RequirePermissions('report.banking')
  cash(@Query(new ZodValidationPipe(bankReportSchema)) q: BankReportQuery) {
    return this.respond(q.format, () => this.reports.bank({ ...q, accountType: 'cash' }));
  }

  @Get('vat-summary')
  @RequirePermissions('report.tax')
  vatSummary(@Query(new ZodValidationPipe(vatReportSchema)) q: VatReportQuery) {
    return this.respond(q.format, () => this.reports.vatSummary(q));
  }

  @Get('vat-transactions')
  @RequirePermissions('report.tax')
  vatTransactions(@Query(new ZodValidationPipe(vatTransactionsSchema)) q: VatTransactionsQuery) {
    return this.respond(q.format, () => this.reports.vatTransactions(q));
  }

  @Get('profit-loss')
  @RequirePermissions('report.profit_loss')
  profitLoss(@Query(new ZodValidationPipe(profitLossSchema)) q: ProfitLossQuery) {
    return this.respond(q.format, () => this.reports.profitLoss(q));
  }
}

/** GET /tax/periods (VAT-006). */
@Controller('tax')
export class TaxPeriodsController {
  constructor(private readonly reports: ReportsService) {}

  @Get('periods')
  @RequirePermissions('tax.view')
  periods(@Query(new ZodValidationPipe(vatPeriodsSchema)) q: VatPeriodsQuery) {
    return this.reports.vatPeriods(q);
  }
}
