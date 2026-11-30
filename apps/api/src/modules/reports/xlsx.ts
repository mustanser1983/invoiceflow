import { StreamableFile } from '@nestjs/common';
import type { Column, Report } from './reports.service.js';

const MONEY_FORMAT = '#,##0.00;[Red]-#,##0.00';

/**
 * Builds an .xlsx file from a report (RPT-101). It uses the very rows and totals the JSON
 * response would contain, so exported figures equal on-screen figures. exceljs is loaded on
 * first use.
 */
export async function reportToXlsx(report: Report, businessName: string): Promise<StreamableFile> {
  const { default: ExcelJS } = await import('exceljs');
  const workbook = new ExcelJS.Workbook();
  workbook.creator = 'Invoiceflow';
  workbook.created = new Date();
  const sheet = workbook.addWorksheet(report.title.slice(0, 31));

  sheet.addRow([businessName]).font = { bold: true, size: 13 };
  sheet.addRow([report.title]).font = { bold: true };
  const period = report.asOf
    ? `As of ${report.asOf}`
    : report.from && report.to
      ? `${report.from} to ${report.to}`
      : '';
  if (period) sheet.addRow([period]);
  if (report.basis) sheet.addRow([report.basis]).font = { italic: true };
  sheet.addRow([]);

  const header = sheet.addRow(report.columns.map((c) => c.header));
  header.font = { bold: true };
  header.eachCell((cell) => {
    cell.border = { bottom: { style: 'thin' } };
  });

  for (const row of report.rows) {
    sheet.addRow(report.columns.map((c) => cellValue(c, (row as Record<string, unknown>)[c.key])));
  }

  if (report.totals) {
    const totals = report.columns.map((c, i) => {
      if (i === 0) return 'Total';
      const v = report.totals![c.key];
      return v !== undefined && c.type === 'money' ? Number(v) : null;
    });
    if (totals.some((v, i) => i > 0 && v !== null)) {
      const row = sheet.addRow(totals);
      row.font = { bold: true };
      row.eachCell((cell) => {
        cell.border = { top: { style: 'thin' } };
      });
    }
  }

  report.columns.forEach((c, i) => {
    const column = sheet.getColumn(i + 1);
    column.width =
      c.type === 'money' ? 16 : c.type === 'date' ? 12 : Math.max(12, c.header.length + 2);
    if (c.type === 'money') column.numFmt = MONEY_FORMAT;
  });

  const buffer = Buffer.from(await workbook.xlsx.writeBuffer());
  const fileName = `${report.title.toLowerCase().replace(/[^a-z0-9]+/g, '-')}-${report.asOf ?? `${report.from ?? ''}_${report.to ?? ''}`}.xlsx`;
  return new StreamableFile(buffer, {
    type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    disposition: `attachment; filename="${fileName}"`,
    length: buffer.length,
  });
}

function cellValue(column: Column, value: unknown): string | number | null {
  if (value === null || value === undefined) return null;
  if (column.type === 'money' || column.type === 'number') return Number(value);
  return String(value);
}
