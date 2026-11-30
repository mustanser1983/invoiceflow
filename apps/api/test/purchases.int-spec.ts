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

describeWithDb('Purchase bills, supplier payments and expenses (Sprint 6)', () => {
  let app: INestApplication;
  let owner: Pool;
  let tenantA: string;
  let tenantB: string;
  let supplier: string;
  let otherSupplier: string;
  let supplierB: string;
  let codes: Record<string, string>;
  let categories: Record<string, string>;
  let cashId: string;
  let bankId: string;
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
      patch: (url: string, body: object, version?: number) => {
        const t = h(http().patch(url));
        if (version !== undefined) t.set('If-Match', String(version));
        return t.send(body);
      },
    };
  };
  const A = () => as('maya', tenantA);
  const B = () => as('nadim', tenantB);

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
        .send({ legalName, address: { line1: 'Shop 9', city: 'Sharjah', emirate: 'Sharjah' } })
        .expect(201)
    ).body.data.id as string;
  }

  async function addMember(uid: string, roleCode: string) {
    await http()
      .post('/api/v1/auth/register')
      .set('Authorization', token(uid))
      .send({ fullName: uid })
      .expect(201);
    await owner.query(
      `INSERT INTO tenant_memberships (tenant_id, user_id, role_id)
       SELECT $1, u.id, r.id FROM users u, roles r WHERE u.auth_provider_id = $2 AND r.tenant_id IS NULL AND r.code = $3`,
      [tenantA, uid, roleCode],
    );
  }

  /** Creates and posts a bill for one line; returns the posted bill. */
  async function postedBill(line: object, extra: object = {}) {
    const draft = await A()
      .post('/api/v1/purchases', { supplierId: supplier, lines: [line], ...extra })
      .expect(201);
    return (await A().post(`/api/v1/purchases/${draft.body.data.id}/post`, {}, key()).expect(200))
      .body.data;
  }

  const taxRows = async (sourceId: string) =>
    (
      await owner.query(
        `SELECT direction, tax_amount, recoverable_amount, is_reversal FROM tax_transaction_lines WHERE source_id = $1 ORDER BY direction, created_at`,
        [sourceId],
      )
    ).rows;
  const balance = async (accountId: string) =>
    (await A().get(`/api/v1/bank-accounts/${accountId}`).expect(200)).body.data.balance;

  beforeAll(async () => {
    owner = ownerPool();
    await migrateTestDb(owner);
    await resetTestDb(owner);
    ({ app } = await createTestApp());
    tenantA = await registerAndCreate('maya', 'Maya Trading LLC');
    tenantB = await registerAndCreate('nadim', 'Nadim Repairs');
    await A()
      .patch('/api/v1/tax/settings', {
        isVatRegistered: true,
        taxRegistrationNumber: '100777888900003',
      })
      .expect(200);
    codes = Object.fromEntries(
      (await A().get('/api/v1/tax/codes').expect(200)).body.data.map(
        (c: { code: string; id: string }) => [c.code, c.id],
      ),
    );
    categories = Object.fromEntries(
      (await A().get('/api/v1/expense-categories').expect(200)).body.data.map(
        (c: { name: string; id: string }) => [c.name, c.id],
      ),
    );
    supplier = (
      await A()
        .post('/api/v1/suppliers', { name: 'Gulf Office Supplies', paymentTermsDays: 30 })
        .expect(201)
    ).body.data.id;
    otherSupplier = (await A().post('/api/v1/suppliers', { name: 'Desert Couriers' }).expect(201))
      .body.data.id;
    supplierB = (await B().post('/api/v1/suppliers', { name: 'B Vendor' }).expect(201)).body.data
      .id;
    cashId = (await A().get('/api/v1/bank-accounts').expect(200)).body.data[0].id;
    bankId = (
      await A()
        .post('/api/v1/bank-accounts', {
          accountName: 'ADCB Current',
          accountType: 'bank',
          openingBalance: '10000',
        })
        .expect(201)
    ).body.data.id;
  });

  afterAll(async () => {
    await app?.close();
    await owner?.end();
  });

  describe('purchase bills (S6-1, S6-2)', () => {
    let billId: string;

    it('B3: a 200 purchase at 5% posts 10 of recoverable input VAT', async () => {
      const bill = await postedBill(
        {
          description: 'Printer paper',
          quantity: '1',
          unitPrice: '200',
          taxCodeId: codes.SR,
          expenseCategoryId: categories['Office supplies'],
        },
        { supplierInvoiceNumber: 'GOS-1001' },
      );
      billId = bill.id;
      expect(bill).toMatchObject({
        status: 'posted',
        internalReference: 'BILL-00001',
        totalAmount: '210.0000',
        taxAmount: '10.0000',
        recoverableTax: '10.0000',
        balanceDue: '210.0000',
        supplierSnapshot: { name: 'Gulf Office Supplies' },
      });
      expect(bill.lines[0]).toMatchObject({
        expenseCategoryId: categories['Office supplies'],
        isRecoverable: true,
      });
      expect(await taxRows(billId)).toEqual([
        {
          direction: 'input',
          tax_amount: '10.0000',
          recoverable_amount: '10.0000',
          is_reversal: false,
        },
      ]);
    });

    it('records non-recoverable VAT as a cost', async () => {
      const bill = await postedBill({
        description: 'Staff lunch',
        quantity: '1',
        unitPrice: '100',
        taxCodeId: codes['SR-NR'],
      });
      expect(bill).toMatchObject({
        taxAmount: '5.0000',
        recoverableTax: '0.0000',
        totalAmount: '105.0000',
      });
      expect((await taxRows(bill.id))[0]).toMatchObject({
        tax_amount: '5.0000',
        recoverable_amount: '0.0000',
      });
    });

    it('self-accounts reverse-charge VAT without adding it to the bill', async () => {
      const bill = await postedBill({
        description: 'Cloud hosting (import)',
        quantity: '1',
        unitPrice: '1000',
        taxCodeId: codes.RC,
      });
      expect(bill).toMatchObject({
        totalAmount: '1000.0000',
        taxAmount: '0.0000',
        recoverableTax: '50.0000',
      });
      expect(await taxRows(bill.id)).toEqual([
        {
          direction: 'input',
          tax_amount: '50.0000',
          recoverable_amount: '50.0000',
          is_reversal: false,
        },
        {
          direction: 'output',
          tax_amount: '50.0000',
          recoverable_amount: '0.0000',
          is_reversal: false,
        },
      ]);
    });

    it('refuses a sales-only tax code and another business’s category', async () => {
      const salesOnly = await A()
        .post('/api/v1/tax/codes', {
          code: 'SO',
          description: 'Sales only',
          taxTreatment: 'standard',
          direction: 'sales',
          rate: '5',
          effectiveFrom: '2018-01-01',
        })
        .expect(201);
      const res = await A()
        .post('/api/v1/purchases', {
          supplierId: supplier,
          lines: [
            { description: 'x', quantity: '1', unitPrice: '1', taxCodeId: salesOnly.body.data.id },
          ],
        })
        .expect(400);
      expect(res.body.error.details[0].field).toBe('lines.0.taxCodeId');
      const bCategory = (await B().get('/api/v1/expense-categories').expect(200)).body.data[0].id;
      const cat = await A()
        .post('/api/v1/purchases', {
          supplierId: supplier,
          lines: [
            { description: 'x', quantity: '1', unitPrice: '1', expenseCategoryId: bCategory },
          ],
        })
        .expect(400);
      expect(cat.body.error.details[0].field).toBe('lines.0.expenseCategoryId');
    });

    it('warns about a repeated supplier invoice number and refuses to post it twice (PUR-002)', async () => {
      const draft = await A()
        .post('/api/v1/purchases', {
          supplierId: supplier,
          supplierInvoiceNumber: 'gos-1001',
          lines: [{ description: 'Dup', quantity: '1', unitPrice: '50' }],
        })
        .expect(201);
      const dupes = await A()
        .get(
          `/api/v1/purchases/duplicates?supplierId=${supplier}&supplierInvoiceNumber=GOS-1001&excludeId=${draft.body.data.id}`,
        )
        .expect(200);
      expect(dupes.body.data.map((d: { id: string }) => d.id)).toEqual([billId]);
      const res = await A()
        .post(`/api/v1/purchases/${draft.body.data.id}/post`, {}, key())
        .expect(409);
      expect(res.body.error.details[0].field).toBe('supplierInvoiceNumber');

      // A different supplier may use the same number.
      const other = await A()
        .post('/api/v1/purchases', {
          supplierId: otherSupplier,
          supplierInvoiceNumber: 'GOS-1001',
          lines: [{ description: 'Ok', quantity: '1', unitPrice: '50' }],
        })
        .expect(201);
      await A().post(`/api/v1/purchases/${other.body.data.id}/post`, {}, key()).expect(200);
    });

    it('locks posted bills in the API and the database', async () => {
      await A().patch(`/api/v1/purchases/${billId}`, { notes: 'x' }, 2).expect(409);
      await expect(
        owner.query(`UPDATE purchase_bills SET total_amount = 1 WHERE id = $1`, [billId]),
      ).rejects.toMatchObject({ code: '55000' });
      await expect(
        owner.query(`DELETE FROM purchase_items WHERE purchase_bill_id = $1`, [billId]),
      ).rejects.toMatchObject({ code: '55000' });
    });
  });

  describe('supplier payments (S6-3)', () => {
    let billId: string;
    let paymentId: string;

    beforeAll(async () => {
      billId = (
        await postedBill({
          description: 'Toner',
          quantity: '2',
          unitPrice: '150',
          taxCodeId: codes.SR,
        })
      ).id; // 315
    });

    it('pays part of a bill from the bank', async () => {
      const res = await A()
        .post(
          '/api/v1/supplier-payments',
          {
            supplierId: supplier,
            paymentMethod: 'bank_transfer',
            bankAccountId: bankId,
            amount: '100',
            allocations: [{ billId, amount: '100' }],
          },
          key(),
        )
        .expect(201);
      paymentId = res.body.data.id;
      expect(res.body.data).toMatchObject({
        paymentNumber: 'PAY-00001',
        allocatedAmount: '100.0000',
      });
      const bill = (await A().get(`/api/v1/purchases/${billId}`).expect(200)).body.data;
      expect(bill).toMatchObject({ status: 'partially_paid', balanceDue: '215.0000' });
      expect(await balance(bankId)).toBe('9900.0000');
    });

    it('refuses to pay more than a bill owes or another supplier’s bill', async () => {
      const over = await A()
        .post(
          '/api/v1/supplier-payments',
          {
            supplierId: supplier,
            paymentMethod: 'bank_transfer',
            bankAccountId: bankId,
            amount: '500',
            allocations: [{ billId, amount: '500' }],
          },
          key(),
        )
        .expect(422);
      expect(over.body.error.code).toBe('ALLOCATION_EXCEEDS_BALANCE');
      await A()
        .post(
          '/api/v1/supplier-payments',
          {
            supplierId: otherSupplier,
            paymentMethod: 'bank_transfer',
            bankAccountId: bankId,
            amount: '10',
            allocations: [{ billId, amount: '10' }],
          },
          key(),
        )
        .expect(400);
    });

    it('refuses to void a bill with payments', async () => {
      await A().post(`/api/v1/purchases/${billId}/void`, { reason: 'wrong' }, key()).expect(409);
    });

    it('voids a payment: the bill reopens and the bank balance is restored', async () => {
      await A()
        .post(
          `/api/v1/supplier-payments/${paymentId}/void`,
          { reason: 'Sent to the wrong account' },
          key(),
        )
        .expect(200);
      const bill = (await A().get(`/api/v1/purchases/${billId}`).expect(200)).body.data;
      expect(bill).toMatchObject({ status: 'posted', balanceDue: '315.0000' });
      expect(await balance(bankId)).toBe('10000.0000');
      await expect(
        owner.query(`DELETE FROM supplier_payments WHERE id = $1`, [paymentId]),
      ).rejects.toMatchObject({ code: '55000' });
    });

    it('voids an unpaid bill and reverses its VAT', async () => {
      await A()
        .post(`/api/v1/purchases/${billId}/void`, { reason: 'Duplicate of BILL-00001' }, key())
        .expect(200);
      const rows = await taxRows(billId);
      expect(rows.map((r) => r.tax_amount).sort()).toEqual(['-15.0000', '15.0000']);
    });
  });

  describe('expenses (S6-4, S6-8)', () => {
    it('records a VAT-inclusive cash expense from amount and category alone (EXP-005)', async () => {
      const before = await balance(cashId);
      const res = await A()
        .post('/api/v1/expenses/quick', { amount: '105', categoryId: categories.Fuel }, key())
        .expect(201);
      expect(res.body.data).toMatchObject({
        expenseNumber: 'EXP-00001',
        status: 'posted',
        description: 'Fuel',
        paymentMethod: 'cash',
        bankAccountId: cashId,
        amount: '100.0000',
        taxAmount: '5.0000',
        recoverableTax: '5.0000',
        totalAmount: '105.0000',
      });
      expect(Number(await balance(cashId))).toBe(Number(before) - 105);
    });

    it('B4: a 100 out-of-scope expense from cash', async () => {
      const res = await A()
        .post(
          '/api/v1/expenses/quick',
          { amount: '100', categoryId: categories['Bank charges'], taxCodeId: codes.OS },
          key(),
        )
        .expect(201);
      expect(res.body.data).toMatchObject({
        amount: '100.0000',
        taxAmount: '0.0000',
        totalAmount: '100.0000',
      });
    });

    it('adds VAT on top when the amount excludes it', async () => {
      const res = await A()
        .post('/api/v1/expenses', {
          amount: '100',
          amountIncludesTax: false,
          categoryId: categories.Telecom,
          bankAccountId: bankId,
        })
        .expect(201);
      expect(res.body.data).toMatchObject({
        status: 'draft',
        amount: '100.0000',
        taxAmount: '5.0000',
        totalAmount: '105.0000',
        paymentMethod: 'bank_transfer',
      });
    });

    it('needs an account for non-cash methods', async () => {
      const res = await A()
        .post('/api/v1/expenses', {
          amount: '10',
          categoryId: categories.Fuel,
          paymentMethod: 'card',
        })
        .expect(400);
      expect(res.body.error.details[0].field).toBe('bankAccountId');
    });

    it('edits a draft, posts it, then voids it, putting the money back', async () => {
      const draft = (
        await A()
          .post('/api/v1/expenses', {
            amount: '50',
            categoryId: categories.Travel,
            bankAccountId: bankId,
            paymentMethod: 'card',
          })
          .expect(201)
      ).body.data;
      const edited = await A()
        .patch(`/api/v1/expenses/${draft.id}`, { amount: '210' }, draft.version)
        .expect(200);
      expect(edited.body.data).toMatchObject({ totalAmount: '210.0000', taxAmount: '10.0000' });
      const before = await balance(bankId);
      const posted = await A().post(`/api/v1/expenses/${draft.id}/post`, {}, key()).expect(200);
      expect(Number(await balance(bankId))).toBe(Number(before) - 210);
      await A()
        .patch(`/api/v1/expenses/${draft.id}`, { amount: '1' }, posted.body.data.version)
        .expect(409);

      await A()
        .post(`/api/v1/expenses/${draft.id}/void`, { reason: 'Personal expense' }, key())
        .expect(200);
      expect(await balance(bankId)).toBe(before);
      expect((await taxRows(draft.id)).map((r) => r.tax_amount).sort()).toEqual([
        '-10.0000',
        '10.0000',
      ]);
    });

    it('lets an unregistered business record VAT it can’t reclaim', async () => {
      const bCategory = (await B().get('/api/v1/expense-categories').expect(200)).body.data[0].id;
      const res = await B()
        .post('/api/v1/expenses/quick', { amount: '105', categoryId: bCategory }, key())
        .expect(201);
      expect(res.body.data).toMatchObject({
        taxAmount: '5.0000',
        recoverableTax: '0.0000',
        isRecoverable: false,
      });
    });
  });

  describe('supplier balances (SUP-003, SUP-005, SUP-006)', () => {
    let fresh: string;

    beforeAll(async () => {
      fresh = (
        await A()
          .post('/api/v1/suppliers', { name: 'Al Noor Printing', paymentTermsDays: 15 })
          .expect(201)
      ).body.data.id;
    });

    it('sets an opening balance once and ages it', async () => {
      const res = await A()
        .post(
          `/api/v1/suppliers/${fresh}/opening-balance`,
          { amount: '1500', asOfDate: '2025-06-30' },
          key(),
        )
        .expect(201);
      expect(res.body.data).toMatchObject({
        billType: 'opening_balance',
        totalAmount: '1500.0000',
        status: 'overdue',
      });
      expect(res.body.data.internalReference).toMatch(/^OB-SUP-/);
      await A()
        .post(
          `/api/v1/suppliers/${fresh}/opening-balance`,
          { amount: '1', asOfDate: '2025-06-30' },
          key(),
        )
        .expect(409);
      const out = await A()
        .get(`/api/v1/suppliers/${fresh}/outstanding?asOf=2026-11-30`)
        .expect(200);
      expect(out.body.data).toMatchObject({ totalOutstanding: '1500.00', balance: '1500.00' });
      expect(out.body.data.ageing.days90plus).toBe('1500.00');
    });

    it('produces a statement whose closing balance matches what is owed', async () => {
      await A()
        .post(
          '/api/v1/supplier-payments',
          {
            supplierId: fresh,
            paymentMethod: 'bank_transfer',
            bankAccountId: bankId,
            amount: '400',
            paymentDate: '2026-11-20',
          },
          key(),
        )
        .expect(201);
      const st = await A()
        .get(`/api/v1/suppliers/${fresh}/statement?from=2026-11-01&to=2026-11-30`)
        .expect(200);
      expect(st.body.data).toMatchObject({
        openingBalance: '1500.00',
        totalPaid: '400.00',
        closingBalance: '1100.00',
      });
      const out = await A()
        .get(`/api/v1/suppliers/${fresh}/outstanding?asOf=2026-11-30`)
        .expect(200);
      expect(out.body.data).toMatchObject({
        unallocatedPayments: '400.00',
        balance: st.body.data.closingBalance,
      });
    });
  });

  describe('isolation and permissions', () => {
    let billA: string;
    let expenseA: string;

    beforeAll(async () => {
      billA = (await postedBill({ description: 'Pens', quantity: '1', unitPrice: '20' })).id;
      expenseA = (
        await A()
          .post('/api/v1/expenses/quick', { amount: '10', categoryId: categories.Other }, key())
          .expect(201)
      ).body.data.id;
    });

    it('keeps one business’s purchases private', async () => {
      await B().get(`/api/v1/purchases/${billA}`).expect(404);
      await B().get(`/api/v1/expenses/${expenseA}`).expect(404);
      const bCash = (await B().get('/api/v1/bank-accounts').expect(200)).body.data[0].id;
      await B()
        .post(
          '/api/v1/supplier-payments',
          {
            supplierId: supplierB,
            paymentMethod: 'cash',
            bankAccountId: bCash,
            amount: '5',
            allocations: [{ billId: billA, amount: '5' }],
          },
          key(),
        )
        .expect(400);
      await B()
        .post('/api/v1/purchases', {
          supplierId: supplier,
          lines: [{ description: 'x', quantity: '1', unitPrice: '1' }],
        })
        .expect(400);
    });

    it('lets a Purchase User record bills and expenses but not pay suppliers', async () => {
      await addMember('omar', 'purchase_user');
      await addMember('rana', 'sales_user');
      await as('omar', tenantA)
        .post('/api/v1/purchases', {
          supplierId: supplier,
          lines: [{ description: 'x', quantity: '1', unitPrice: '1' }],
        })
        .expect(201);
      await as('omar', tenantA)
        .post('/api/v1/expenses/quick', { amount: '5', categoryId: categories.Other }, key())
        .expect(201);
      await as('omar', tenantA)
        .post(
          '/api/v1/supplier-payments',
          { supplierId: supplier, paymentMethod: 'cash', bankAccountId: cashId, amount: '5' },
          key(),
        )
        .expect(403);
      await as('rana', tenantA).get('/api/v1/purchases').expect(403);
    });
  });
});
