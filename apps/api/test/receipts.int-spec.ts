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

describeWithDb('Receipts, bank accounts and customer balances (Sprint 5)', () => {
  let app: INestApplication;
  let owner: Pool;
  let tenantA: string;
  let tenantB: string;
  let customer: string;
  let otherCustomer: string;
  let customerB: string;
  let item: string;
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
      patch: (url: string, body: object) => h(http().patch(url)).send(body),
    };
  };
  const A = () => as('imran', tenantA);
  const B = () => as('jamila', tenantB);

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
        .send({ legalName, address: { line1: 'Unit 4', city: 'Ajman', emirate: 'Ajman' } })
        .expect(201)
    ).body.data.id as string;
  }

  /** Issues an invoice for `qty` × 1,000 + 5% VAT and returns its id. */
  async function issuedInvoice(
    customerId = customer,
    qty = '1',
    extra: object = {},
  ): Promise<string> {
    const draft = await A()
      .post('/api/v1/invoices', { customerId, lines: [{ itemId: item, quantity: qty }], ...extra })
      .expect(201);
    await A().post(`/api/v1/invoices/${draft.body.data.id}/issue`, {}, key()).expect(200);
    return draft.body.data.id;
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

  const invoice = async (id: string) =>
    (await A().get(`/api/v1/invoices/${id}`).expect(200)).body.data;
  const account = async (id: string) =>
    (await A().get(`/api/v1/bank-accounts/${id}`).expect(200)).body.data;

  beforeAll(async () => {
    owner = ownerPool();
    await migrateTestDb(owner);
    await resetTestDb(owner);
    ({ app } = await createTestApp());
    tenantA = await registerAndCreate('imran', 'Imran Electronics LLC');
    tenantB = await registerAndCreate('jamila', 'Jamila Studio');
    await A()
      .patch('/api/v1/tax/settings', {
        isVatRegistered: true,
        taxRegistrationNumber: '100555666700003',
      })
      .expect(200);
    const codes = (await A().get('/api/v1/tax/codes').expect(200)).body.data;
    const sr = codes.find((c: { code: string }) => c.code === 'SR').id;
    customer = (
      await A().post('/api/v1/customers', { name: 'Oasis Mall', paymentTermsDays: 30 }).expect(201)
    ).body.data.id;
    otherCustomer = (await A().post('/api/v1/customers', { name: 'Palm Clinic' }).expect(201)).body
      .data.id;
    customerB = (await B().post('/api/v1/customers', { name: 'B Client' }).expect(201)).body.data
      .id;
    item = (
      await A()
        .post('/api/v1/items', {
          name: 'LED panel',
          itemType: 'product',
          sellingPrice: '1000',
          defaultTaxCodeId: sr,
        })
        .expect(201)
    ).body.data.id;
  });

  afterAll(async () => {
    await app?.close();
    await owner?.end();
  });

  describe('bank and cash accounts (S5-1)', () => {
    it('gives every business a Cash account', async () => {
      const res = await A().get('/api/v1/bank-accounts').expect(200);
      expect(res.body.data).toEqual([
        expect.objectContaining({ accountName: 'Cash', accountType: 'cash', balance: '0.0000' }),
      ]);
      cashId = res.body.data[0].id;
    });

    it('creates a bank account, storing only the last 4 digits', async () => {
      const res = await A()
        .post('/api/v1/bank-accounts', {
          accountName: 'Emirates NBD Current',
          accountType: 'bank',
          bankName: 'Emirates NBD',
          accountNumberLast4: '4821',
          openingBalance: '5000',
        })
        .expect(201);
      bankId = res.body.data.id;
      expect(res.body.data).toMatchObject({
        accountNumberLast4: '4821',
        openingBalance: '5000.0000',
        balance: '5000.0000',
      });
      await A()
        .post('/api/v1/bank-accounts', {
          accountName: 'Full number',
          accountType: 'bank',
          accountNumberLast4: '1012345678901',
        })
        .expect(400);
      await A()
        .post('/api/v1/bank-accounts', { accountName: 'Cash', accountType: 'cash' })
        .expect(409);
    });
  });

  describe('financial test pack B, sales side (S5-2)', () => {
    let invoiceId: string;
    let receiptId: string;

    it('B1 + B2: a 600 payment against a 1,050 invoice leaves 450 to pay', async () => {
      invoiceId = await issuedInvoice();
      const res = await A()
        .post(
          '/api/v1/receipts',
          {
            customerId: customer,
            paymentMethod: 'bank_transfer',
            bankAccountId: bankId,
            amount: '600',
            reference: 'TT-8812',
            allocations: [{ invoiceId, amount: '600' }],
          },
          key(),
        )
        .expect(201);
      receiptId = res.body.data.id;
      expect(res.body.data).toMatchObject({
        receiptNumber: 'RCT-00001',
        amount: '600.0000',
        allocatedAmount: '600.0000',
        unallocatedAmount: '0.0000',
        status: 'posted',
      });
      expect(res.body.data.allocations).toEqual([
        expect.objectContaining({ invoiceId, allocatedAmount: '600.0000' }),
      ]);

      expect(await invoice(invoiceId)).toMatchObject({
        status: 'partially_paid',
        amountPaid: '600.0000',
        balanceDue: '450.0000',
      });
      expect((await account(bankId)).balance).toBe('5600.0000');
    });

    it('rejects allocating more than the invoice balance (test pack C1)', async () => {
      const res = await A()
        .post(
          '/api/v1/receipts',
          {
            customerId: customer,
            paymentMethod: 'cash',
            bankAccountId: cashId,
            amount: '500',
            allocations: [{ invoiceId, amount: '500' }],
          },
          key(),
        )
        .expect(422);
      expect(res.body.error.code).toBe('ALLOCATION_EXCEEDS_BALANCE');
      expect(res.body.error.message).toContain('450.00');
      // Nothing was recorded: no receipt, no cash movement.
      expect((await account(cashId)).balance).toBe('0.0000');
    });

    it('rejects allocations larger than the receipt, zero amounts and duplicates', async () => {
      await A()
        .post(
          '/api/v1/receipts',
          {
            customerId: customer,
            paymentMethod: 'cash',
            bankAccountId: cashId,
            amount: '100',
            allocations: [{ invoiceId, amount: '200' }],
          },
          key(),
        )
        .expect(422);
      await A()
        .post(
          '/api/v1/receipts',
          { customerId: customer, paymentMethod: 'cash', bankAccountId: cashId, amount: '0' },
          key(),
        )
        .expect(400);
      await A()
        .post(
          '/api/v1/receipts',
          {
            customerId: customer,
            paymentMethod: 'cash',
            bankAccountId: cashId,
            amount: '100',
            allocations: [
              { invoiceId, amount: '50' },
              { invoiceId, amount: '50' },
            ],
          },
          key(),
        )
        .expect(400);
    });

    it('records a payment once even when retried (test pack C8)', async () => {
      const k = key();
      const body = {
        customerId: customer,
        paymentMethod: 'cash',
        bankAccountId: cashId,
        amount: '50',
        allocations: [{ invoiceId, amount: '50' }],
      };
      const first = await A().post('/api/v1/receipts', body, k).expect(201);
      const retry = await A().post('/api/v1/receipts', body, k).expect(201);
      expect(retry.headers['idempotent-replayed']).toBe('true');
      expect(retry.body.data.id).toBe(first.body.data.id);
      expect((await invoice(invoiceId)).balanceDue).toBe('400.0000');
      expect((await account(cashId)).balance).toBe('50.0000');
    });

    it('stops concurrent receipts from over-paying an invoice', async () => {
      const body = {
        customerId: customer,
        paymentMethod: 'cash',
        bankAccountId: cashId,
        amount: '300',
        allocations: [{ invoiceId, amount: '300' }],
      };
      const results = await Promise.all([
        A().post('/api/v1/receipts', body, key()),
        A().post('/api/v1/receipts', body, key()),
      ]);
      expect(results.map((r) => r.status).sort()).toEqual([201, 422]);
      expect(await invoice(invoiceId)).toMatchObject({
        amountPaid: '950.0000',
        balanceDue: '100.0000',
      });
    });

    it('refuses to cancel an invoice that has payments (test pack C5)', async () => {
      const res = await A()
        .post(`/api/v1/invoices/${invoiceId}/cancel`, { reason: 'mistake' }, key())
        .expect(409);
      expect(res.body.error.code).toBe('INVALID_STATE_TRANSITION');
    });

    it('voids a receipt: reopens the invoice and reverses the bank entry (RCP-009)', async () => {
      const res = await A()
        .post(`/api/v1/receipts/${receiptId}/void`, { reason: 'Bounced transfer' }, key())
        .expect(200);
      expect(res.body.data).toMatchObject({ status: 'void', voidReason: 'Bounced transfer' });
      expect(res.body.data.allocations[0].reversedAt).toBeTruthy();
      expect(await invoice(invoiceId)).toMatchObject({
        amountPaid: '350.0000',
        balanceDue: '700.0000',
        status: 'partially_paid',
      });
      expect((await account(bankId)).balance).toBe('5000.0000');
      await A().post(`/api/v1/receipts/${receiptId}/void`, { reason: 'again' }, key()).expect(409);
    });

    it('locks posted receipts in the database', async () => {
      await expect(
        owner.query(`UPDATE receipts SET amount = 1 WHERE id = $1`, [receiptId]),
      ).rejects.toMatchObject({ code: '55000' });
      await expect(
        owner.query(`DELETE FROM receipts WHERE id = $1`, [receiptId]),
      ).rejects.toMatchObject({ code: '55000' });
    });
  });

  describe('payment method and account rules', () => {
    it('sends cash to cash accounts and other methods to bank accounts', async () => {
      const cashToBank = await A()
        .post(
          '/api/v1/receipts',
          { customerId: customer, paymentMethod: 'cash', bankAccountId: bankId, amount: '10' },
          key(),
        )
        .expect(400);
      expect(cashToBank.body.error.details[0].field).toBe('bankAccountId');
      await A()
        .post(
          '/api/v1/receipts',
          { customerId: customer, paymentMethod: 'card', bankAccountId: cashId, amount: '10' },
          key(),
        )
        .expect(400);
    });

    it('only applies a receipt to that customer’s invoices', async () => {
      const otherInvoice = await issuedInvoice(otherCustomer);
      const res = await A()
        .post(
          '/api/v1/receipts',
          {
            customerId: customer,
            paymentMethod: 'cash',
            bankAccountId: cashId,
            amount: '10',
            allocations: [{ invoiceId: otherInvoice, amount: '10' }],
          },
          key(),
        )
        .expect(400);
      expect(res.body.error.details[0].field).toBe('allocations.0.invoiceId');
    });
  });

  describe('advances and later allocation (RCP-003)', () => {
    it('holds an unallocated receipt as credit and applies it later', async () => {
      const receipt = await A()
        .post(
          '/api/v1/receipts',
          {
            customerId: otherCustomer,
            paymentMethod: 'cash',
            bankAccountId: cashId,
            amount: '2000',
          },
          key(),
        )
        .expect(201);
      expect(receipt.body.data.unallocatedAmount).toBe('2000.0000');

      const before = await A().get(`/api/v1/customers/${otherCustomer}/outstanding`).expect(200);
      expect(before.body.data).toMatchObject({
        totalOutstanding: '1050.00',
        unallocatedCredit: '2000.00',
        balance: '-950.00',
      });

      const open = before.body.data.invoices[0].id;
      const res = await A()
        .post(
          `/api/v1/receipts/${receipt.body.data.id}/allocate`,
          { allocations: [{ invoiceId: open, amount: '1050' }] },
          key(),
        )
        .expect(200);
      expect(res.body.data).toMatchObject({
        allocatedAmount: '1050.0000',
        unallocatedAmount: '950.0000',
      });
      expect((await invoice(open)).status).toBe('paid');
      await A()
        .post(
          `/api/v1/receipts/${receipt.body.data.id}/allocate`,
          { allocations: [{ invoiceId: open, amount: '1' }] },
          key(),
        )
        .expect(409);
    });
  });

  describe('opening balances, ageing and statements (S3-4, S5-7, S5-8)', () => {
    let fresh: string;

    beforeAll(async () => {
      fresh = (
        await A()
          .post('/api/v1/customers', { name: 'Sahara Logistics', paymentTermsDays: 30 })
          .expect(201)
      ).body.data.id;
    });

    it('records an opening balance once, with no VAT', async () => {
      const res = await A()
        .post(
          `/api/v1/customers/${fresh}/opening-balance`,
          { amount: '2000', asOfDate: '2025-01-01' },
          key(),
        )
        .expect(201);
      expect(res.body.data).toMatchObject({
        invoiceType: 'opening_balance',
        status: 'overdue',
        totalAmount: '2000.0000',
        taxAmount: '0.0000',
      });
      expect(res.body.data.invoiceNumber).toMatch(/^OB-CUS-/);
      const { rows } = await owner.query(
        `SELECT 1 FROM tax_transaction_lines WHERE source_id = $1`,
        [res.body.data.id],
      );
      expect(rows).toEqual([]);
      await A()
        .post(
          `/api/v1/customers/${fresh}/opening-balance`,
          { amount: '1', asOfDate: '2025-01-01' },
          key(),
        )
        .expect(409);
    });

    it('ages what is owed into buckets that add up', async () => {
      const recent = await issuedInvoice(fresh, '1', {
        invoiceDate: '2026-11-01',
        dueDate: '2026-11-10',
      });
      const res = await A()
        .get(`/api/v1/customers/${fresh}/outstanding?asOf=2026-11-30`)
        .expect(200);
      const { ageing, totalOutstanding, invoices } = res.body.data;
      expect(ageing).toEqual({
        current: '0.00',
        days1to30: '1050.00',
        days31to60: '0.00',
        days61to90: '0.00',
        days90plus: '2000.00',
      });
      expect(totalOutstanding).toBe('3050.00');
      expect(invoices.find((i: { id: string }) => i.id === recent)).toMatchObject({
        daysOverdue: 20,
        bucket: 'days1to30',
      });
    });

    it('produces a statement whose closing balance matches what is owed', async () => {
      await A()
        .post(
          '/api/v1/receipts',
          {
            customerId: fresh,
            paymentMethod: 'cash',
            bankAccountId: cashId,
            amount: '500',
            receiptDate: '2026-11-15',
          },
          key(),
        )
        .expect(201);
      const st = await A()
        .get(`/api/v1/customers/${fresh}/statement?from=2026-11-01&to=2026-11-30`)
        .expect(200);
      expect(st.body.data).toMatchObject({
        openingBalance: '2000.00',
        totalDebits: '1050.00',
        totalCredits: '500.00',
        closingBalance: '2550.00',
      });
      expect(
        st.body.data.entries.map((e: { type: string; balance: string }) => [e.type, e.balance]),
      ).toEqual([
        ['invoice', '3050.00'],
        ['receipt', '2550.00'],
      ]);
      const owed = await A()
        .get(`/api/v1/customers/${fresh}/outstanding?asOf=2026-11-30`)
        .expect(200);
      expect(owed.body.data.balance).toBe(st.body.data.closingBalance);
    });

    it('validates the statement range', async () => {
      await A()
        .get(`/api/v1/customers/${fresh}/statement?from=2026-12-01&to=2026-11-01`)
        .expect(400);
    });
  });

  describe('isolation and permissions', () => {
    let invoiceA: string;
    let receiptA: string;

    beforeAll(async () => {
      invoiceA = await issuedInvoice();
      receiptA = (
        await A()
          .post(
            '/api/v1/receipts',
            { customerId: customer, paymentMethod: 'cash', bankAccountId: cashId, amount: '10' },
            key(),
          )
          .expect(201)
      ).body.data.id;
    });

    it('keeps receipts, accounts and balances private to each business', async () => {
      await B().get(`/api/v1/receipts/${receiptA}`).expect(404);
      await B().get(`/api/v1/bank-accounts/${bankId}`).expect(404);
      await B().get(`/api/v1/customers/${customer}/outstanding`).expect(400);
      const bCash = (await B().get('/api/v1/bank-accounts').expect(200)).body.data[0].id;
      const res = await B()
        .post(
          '/api/v1/receipts',
          {
            customerId: customerB,
            paymentMethod: 'cash',
            bankAccountId: bCash,
            amount: '10',
            allocations: [{ invoiceId: invoiceA, amount: '10' }],
          },
          key(),
        )
        .expect(400);
      expect(res.body.error.details[0].field).toBe('allocations.0.invoiceId');
      await B()
        .post(
          '/api/v1/receipts',
          { customerId: customerB, paymentMethod: 'cash', bankAccountId: cashId, amount: '10' },
          key(),
        )
        .expect(400);
    });

    it('lets a Cashier record receipts and a Sales User only view them', async () => {
      await addMember('kareem', 'cashier');
      await addMember('lina', 'sales_user');
      await as('kareem', tenantA)
        .post(
          '/api/v1/receipts',
          { customerId: customer, paymentMethod: 'cash', bankAccountId: cashId, amount: '5' },
          key(),
        )
        .expect(201);
      await as('lina', tenantA).get('/api/v1/receipts').expect(200);
      await as('lina', tenantA)
        .post(
          '/api/v1/receipts',
          { customerId: customer, paymentMethod: 'cash', bankAccountId: cashId, amount: '5' },
          key(),
        )
        .expect(403);
    });
  });
});
