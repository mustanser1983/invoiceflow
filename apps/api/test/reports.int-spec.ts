import { INestApplication } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import request from 'supertest';
import { token } from './support/fake-auth.provider.js';
import {
  createTestApp,
  describeWithDb,
  migrateTestDb,
  ownerPool,
  resetTestDb,
} from './support/test-app.js';

/**
 * Financial test pack B (SPRINT_BACKLOG.md §4), February 2026, VAT-registered, AED:
 * B1 invoice 1 × 1,000 SR · B2 receipt 600 to bank · B3 bill 1 × 200 SR unpaid · B4 expense 100 OS from cash.
 */
describeWithDb('Reports and VAT (Sprint 8, test pack B)', () => {
  let app: INestApplication;
  let owner: Pool;
  let tenantA: string;
  let tenantB: string;
  const FEB = 'from=2026-02-01&to=2026-02-28';
  const http = () => request(app.getHttpServer());
  const key = () => `test-${randomUUID()}`;

  const as = (uid: string, tenant: string) => {
    const h = (t: request.Test) => t.set('Authorization', token(uid)).set('X-Tenant-Id', tenant);
    return {
      get: (url: string) => h(http().get(url)),
      post: (url: string, body: object = {}, k?: string) => {
        const t = h(http().post(url));
        if (k) t.set('Idempotency-Key', k);
        return t.send(body);
      },
      patch: (url: string, body: object) => h(http().patch(url)).send(body),
    };
  };
  const A = () => as('wafa', tenantA);
  const B = () => as('yusuf', tenantB);

  async function registerAndCreate(uid: string, legalName: string) {
    await http()
      .post('/api/v1/auth/register')
      .set('Authorization', token(uid))
      .send({ fullName: uid })
      .expect(201);
    return (
      await http()
        .post('/api/v1/tenants')
        .set('Authorization', token(uid))
        .send({ legalName })
        .expect(201)
    ).body.data.id as string;
  }

  beforeAll(async () => {
    owner = ownerPool();
    await migrateTestDb(owner);
    await resetTestDb(owner);
    ({ app } = await createTestApp());
    tenantA = await registerAndCreate('wafa', 'Wafa Trading LLC');
    tenantB = await registerAndCreate('yusuf', 'Yusuf Ventures');
    await A()
      .patch('/api/v1/tax/settings', {
        isVatRegistered: true,
        taxRegistrationNumber: '100123123100003',
      })
      .expect(200);

    const codes = Object.fromEntries(
      (await A().get('/api/v1/tax/codes').expect(200)).body.data.map(
        (c: { code: string; id: string }) => [c.code, c.id],
      ),
    );
    const cats = Object.fromEntries(
      (await A().get('/api/v1/expense-categories').expect(200)).body.data.map(
        (c: { name: string; id: string }) => [c.name, c.id],
      ),
    );
    const cashId = (await A().get('/api/v1/bank-accounts').expect(200)).body.data[0].id;
    const bankId = (
      await A()
        .post('/api/v1/bank-accounts', {
          accountName: 'FAB Current',
          accountType: 'bank',
          openingBalance: '10000',
          openingBalanceDate: '2026-01-01',
        })
        .expect(201)
    ).body.data.id;
    const customer = (
      await A()
        .post('/api/v1/customers', { name: 'Coral Bay Resort', paymentTermsDays: 30 })
        .expect(201)
    ).body.data.id;
    const supplier = (
      await A()
        .post('/api/v1/suppliers', { name: 'Falcon Stationers', paymentTermsDays: 30 })
        .expect(201)
    ).body.data.id;

    // B1: issue 1,000 + 5% VAT.
    const inv = (
      await A()
        .post('/api/v1/invoices', {
          customerId: customer,
          invoiceDate: '2026-02-03',
          lines: [
            {
              description: 'Event services',
              quantity: '1',
              unitPrice: '1000',
              taxCodeId: codes.SR,
            },
          ],
        })
        .expect(201)
    ).body.data.id;
    await A().post(`/api/v1/invoices/${inv}/issue`, {}, key()).expect(200);
    // B2: receive 600 into the bank.
    await A()
      .post(
        '/api/v1/receipts',
        {
          customerId: customer,
          receiptDate: '2026-02-10',
          paymentMethod: 'bank_transfer',
          bankAccountId: bankId,
          amount: '600',
          allocations: [{ invoiceId: inv, amount: '600' }],
        },
        key(),
      )
      .expect(201);
    // B3: purchase 200 + 5% VAT, unpaid.
    const bill = (
      await A()
        .post('/api/v1/purchases', {
          supplierId: supplier,
          billDate: '2026-02-12',
          lines: [
            {
              description: 'Paper',
              quantity: '1',
              unitPrice: '200',
              taxCodeId: codes.SR,
              expenseCategoryId: cats['Office supplies'],
            },
          ],
        })
        .expect(201)
    ).body.data.id;
    await A().post(`/api/v1/purchases/${bill}/post`, {}, key()).expect(200);
    // B4: expense 100, out of scope, from cash.
    await A()
      .post(
        '/api/v1/expenses/quick',
        {
          amount: '100',
          categoryId: cats['Bank charges'],
          taxCodeId: codes.OS,
          expenseDate: '2026-02-15',
          bankAccountId: cashId,
        },
        key(),
      )
      .expect(201);

    // Noise that must NOT appear in reports: a draft, a cancelled invoice, and another month.
    await A()
      .post('/api/v1/invoices', {
        customerId: customer,
        invoiceDate: '2026-02-20',
        lines: [{ description: 'Draft', quantity: '1', unitPrice: '5000', taxCodeId: codes.SR }],
      })
      .expect(201);
    const cancelled = (
      await A()
        .post('/api/v1/invoices', {
          customerId: customer,
          invoiceDate: '2026-02-21',
          lines: [{ description: 'Oops', quantity: '1', unitPrice: '500', taxCodeId: codes.SR }],
        })
        .expect(201)
    ).body.data.id;
    await A().post(`/api/v1/invoices/${cancelled}/issue`, {}, key()).expect(200);
    await A()
      .post(`/api/v1/invoices/${cancelled}/cancel`, { reason: 'Wrong customer' }, key())
      .expect(200);
    const march = (
      await A()
        .post('/api/v1/invoices', {
          customerId: customer,
          invoiceDate: '2026-03-02',
          lines: [{ description: 'March', quantity: '1', unitPrice: '300', taxCodeId: codes.SR }],
        })
        .expect(201)
    ).body.data.id;
    await A().post(`/api/v1/invoices/${march}/issue`, {}, key()).expect(200);
  });

  afterAll(async () => {
    await app?.close();
    await owner?.end();
  });

  it('dashboard matches test pack B (DSH-001, DSH-003)', async () => {
    const res = await A().get(`/api/v1/reports/dashboard?period=custom&${FEB}`).expect(200);
    expect(res.body.data).toMatchObject({
      sales: '1000.00',
      collections: '600.00',
      receivablesOutstanding: '450.00',
      purchases: '200.00',
      expenses: '100.00',
      payablesOutstanding: '210.00',
      outputVat: '50.00',
      inputVat: '10.00',
      netVatPayable: '40.00',
      estimatedProfit: '700.00',
      bankBalance: '10600.00',
      cashBalance: '-100.00',
    });
    expect(res.body.data.links.sales).toBe('/reports/sales?from=2026-02-01&to=2026-02-28');
  });

  it('VAT summary: output 50, recoverable input 10, net 40 payable (RPT-010)', async () => {
    const res = await A().get(`/api/v1/reports/vat-summary?${FEB}`).expect(200);
    expect(res.body.data).toMatchObject({
      output: { standardRated: { taxable: '1000.00', vat: '50.00' }, totalVat: '50.00' },
      input: {
        standardRated: { taxable: '200.00', vat: '10.00', recoverable: '10.00' },
        totalRecoverable: '10.00',
        nonRecoverableVat: '0.00',
      },
      netVatPayable: '40.00',
      position: 'payable',
    });
    expect(res.body.data.input.outOfScope.taxable).toBe('100.00');
  });

  it('VAT detail adds up to the summary, cancellation rows included', async () => {
    const res = await A()
      .get(`/api/v1/reports/vat-transactions?${FEB}&direction=output`)
      .expect(200);
    expect(res.body.data.totals).toMatchObject({ vat: '50.00', taxable: '1000.00' });
    expect(res.body.data.rows.filter((r: { is_reversal: boolean }) => r.is_reversal)).toHaveLength(
      1,
    );
  });

  it('sales, collections and receivables', async () => {
    const sales = await A().get(`/api/v1/reports/sales?${FEB}`).expect(200);
    expect(sales.body.data.rows).toHaveLength(1);
    expect(sales.body.data.totals).toMatchObject({
      taxable: '1000.00',
      vat: '50.00',
      total: '1050.00',
      paid: '600.00',
      balance: '450.00',
    });
    const collections = await A().get(`/api/v1/reports/collections?${FEB}`).expect(200);
    expect(collections.body.data.totals.amount).toBe('600.00');
    const recv = await A().get('/api/v1/reports/receivables?asOf=2026-02-28').expect(200);
    expect(recv.body.data.totals).toMatchObject({
      current: '450.00',
      total: '450.00',
      net: '450.00',
    });
  });

  it('purchases, expenses and payables', async () => {
    const purchases = await A().get(`/api/v1/reports/purchases?${FEB}`).expect(200);
    expect(purchases.body.data.totals).toMatchObject({
      taxable: '200.00',
      vat: '10.00',
      recoverable: '10.00',
      total: '210.00',
    });
    const expenses = await A().get(`/api/v1/reports/expenses?${FEB}`).expect(200);
    expect(expenses.body.data.totals).toMatchObject({ net: '100.00', total: '100.00' });
    expect(expenses.body.data.byCategory).toEqual([
      expect.objectContaining({ category: 'Bank charges', total: '100.00' }),
    ]);
    const payables = await A().get('/api/v1/reports/payables?asOf=2026-02-28').expect(200);
    expect(payables.body.data.totals.total).toBe('210.00');
  });

  it('bank and cash: opening, in, out, closing', async () => {
    const bank = await A().get(`/api/v1/reports/bank?${FEB}`).expect(200);
    expect(bank.body.data.rows).toEqual([
      expect.objectContaining({
        opening: '10000.00',
        money_in: '600.00',
        money_out: '0.00',
        closing: '10600.00',
      }),
    ]);
    const cash = await A().get(`/api/v1/reports/cash?${FEB}`).expect(200);
    expect(cash.body.data.totals).toMatchObject({
      opening: '0.00',
      money_out: '100.00',
      closing: '-100.00',
    });
  });

  it('management P&L: 1,000 − 200 − 100 = 700 (RPT-011)', async () => {
    const res = await A().get(`/api/v1/reports/profit-loss?${FEB}`).expect(200);
    expect(res.body.data).toMatchObject({
      income: { sales: '1000.00' },
      grossProfit: '1000.00',
      netProfit: '700.00',
    });
    expect(res.body.data.operatingExpenses.lines).toEqual(
      expect.arrayContaining([
        { category: 'Office supplies', amount: '200.00' },
        { category: 'Bank charges', amount: '100.00' },
      ]),
    );
    expect(res.body.data.basis).toMatch(/estimate/);
  });

  it('defaults to the current month and validates ranges', async () => {
    const res = await A().get('/api/v1/reports/sales').expect(200);
    expect(res.body.data.from.slice(8)).toBe('01');
    await A().get('/api/v1/reports/sales?from=2026-03-01&to=2026-02-01').expect(400);
    await A().get('/api/v1/reports/dashboard?period=custom').expect(400);
  });

  it('exports the same figures to Excel (RPT-101)', async () => {
    const res = await A()
      .get(`/api/v1/reports/sales?${FEB}&format=xlsx`)
      .buffer(true)
      .parse((r, cb) => {
        const chunks: Buffer[] = [];
        r.on('data', (c: Buffer) => chunks.push(c));
        r.on('end', () => cb(null, Buffer.concat(chunks)));
      })
      .expect(200);
    expect(res.headers['content-type']).toContain('spreadsheetml');
    expect(res.headers['content-disposition']).toContain('sales-2026-02-01_2026-02-28.xlsx');
    const { default: ExcelJS } = await import('exceljs');
    const wb = new ExcelJS.Workbook();
    // exceljs types its Buffer parameter against an older @types/node.
    await wb.xlsx.load(res.body as Parameters<typeof wb.xlsx.load>[0]);
    const values = wb.worksheets[0]!.getSheetValues()
      .flat()
      .filter((v) => typeof v === 'number');
    // The data row and the total row both show the 1,050 total.
    expect(values.filter((v) => v === 1050)).toHaveLength(2);
  });

  it('needs report.export to download', async () => {
    const role = randomUUID();
    await owner.query(`INSERT INTO roles (id, tenant_id, name) VALUES ($1, $2, 'Report viewer')`, [
      role,
      tenantA,
    ]);
    await owner.query(
      `INSERT INTO role_permissions (role_id, permission_id) SELECT $1, id FROM permissions WHERE permission_code IN ('report.sales')`,
      [role],
    );
    await http()
      .post('/api/v1/auth/register')
      .set('Authorization', token('zaid'))
      .send({ fullName: 'Zaid' })
      .expect(201);
    await owner.query(
      `INSERT INTO tenant_memberships (tenant_id, user_id, role_id) SELECT $1, id, $2 FROM users WHERE auth_provider_id = 'zaid'`,
      [tenantA, role],
    );
    await as('zaid', tenantA).get(`/api/v1/reports/sales?${FEB}`).expect(200);
    const res = await as('zaid', tenantA)
      .get(`/api/v1/reports/sales?${FEB}&format=xlsx`)
      .expect(403);
    expect(res.body.error.code).toBe('PERMISSION_DENIED');
    await as('zaid', tenantA).get(`/api/v1/reports/profit-loss?${FEB}`).expect(403);
  });

  it('shows another business nothing', async () => {
    const res = await B().get(`/api/v1/reports/dashboard?period=custom&${FEB}`).expect(200);
    expect(res.body.data).toMatchObject({
      sales: '0.00',
      receivablesOutstanding: '0.00',
      bankBalance: '0.00',
      estimatedProfit: '0.00',
    });
    const vat = await B().get(`/api/v1/reports/vat-summary?${FEB}`).expect(200);
    expect(vat.body.data.netVatPayable).toBe('0.00');
  });

  it('lists VAT periods from the tax settings (VAT-006)', async () => {
    await A()
      .patch('/api/v1/tax/settings', { reportingFrequency: 'quarterly', periodStartMonth: 2 })
      .expect(200);
    const res = await A().get('/api/v1/tax/periods?count=4').expect(200);
    expect(res.body.data).toHaveLength(4);
    for (const p of res.body.data) expect(['02', '05', '08', '11']).toContain(p.from.slice(5, 7));
  });
});
