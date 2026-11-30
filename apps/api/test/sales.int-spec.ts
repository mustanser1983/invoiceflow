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

describeWithDb('Quotations and invoices (Sprint 4)', () => {
  let app: INestApplication;
  let owner: Pool;
  let tenantA: string;
  let tenantB: string;
  let customerA: string;
  let customerB: string;
  let itemA: string;
  let codes: Record<string, string>;
  const http = () => request(app.getHttpServer());

  const as = (uid: string, tenant: string) => {
    const h = (t: request.Test) => t.set('Authorization', token(uid)).set('X-Tenant-Id', tenant);
    return {
      get: (url: string) => h(http().get(url)),
      post: (url: string, body: object = {}, key?: string) => {
        const t = h(http().post(url));
        if (key) t.set('Idempotency-Key', key);
        return t.send(body);
      },
      patch: (url: string, body: object, version?: number) => {
        const t = h(http().patch(url));
        if (version !== undefined) t.set('If-Match', String(version));
        return t.send(body);
      },
      delete: (url: string) => h(http().delete(url)),
    };
  };
  const A = () => as('farah', tenantA);
  const B = () => as('ghassan', tenantB);
  const key = () => `test-${randomUUID()}`;

  async function registerAndCreate(uid: string, legalName: string) {
    await http()
      .post('/api/v1/auth/register')
      .set('Authorization', token(uid))
      .send({ fullName: uid })
      .expect(201);
    const res = await http()
      .post('/api/v1/tenants')
      .set('Authorization', token(uid))
      .send({ legalName, address: { line1: 'Office 1', city: 'Dubai', emirate: 'Dubai' } })
      .expect(201);
    return res.body.data.id as string;
  }

  /** Runs owner SQL on a locked document table with its guard triggers lifted. */
  async function withoutGuards(table: string, sql: string, params: unknown[]) {
    const client = await owner.connect();
    try {
      await client.query('BEGIN');
      await client.query(`ALTER TABLE ${table} DISABLE TRIGGER USER`);
      await client.query(sql, params);
      await client.query(`ALTER TABLE ${table} ENABLE TRIGGER USER`);
      await client.query('COMMIT');
    } finally {
      client.release();
    }
  }

  beforeAll(async () => {
    owner = ownerPool();
    await migrateTestDb(owner);
    await resetTestDb(owner);
    ({ app } = await createTestApp());

    tenantA = await registerAndCreate('farah', 'Farah General Trading LLC');
    tenantB = await registerAndCreate('ghassan', 'Ghassan Freelance');
    await A()
      .patch('/api/v1/tax/settings', {
        isVatRegistered: true,
        taxRegistrationNumber: '100200300400003',
      })
      .expect(200);

    const list = await A().get('/api/v1/tax/codes').expect(200);
    codes = Object.fromEntries(
      list.body.data.map((c: { code: string; id: string }) => [c.code, c.id]),
    );
    customerA = (
      await A()
        .post('/api/v1/customers', {
          name: 'Desert Rose Hotels',
          taxRegistrationNumber: '100999888700003',
          paymentTermsDays: 30,
        })
        .expect(201)
    ).body.data.id;
    customerB = (await B().post('/api/v1/customers', { name: 'B Client' }).expect(201)).body.data
      .id;
    itemA = (
      await A()
        .post('/api/v1/items', {
          name: 'Room booking',
          itemType: 'service',
          sellingPrice: '1000',
          defaultTaxCodeId: codes.SR,
        })
        .expect(201)
    ).body.data.id;
  });

  afterAll(async () => {
    await app?.close();
    await owner?.end();
  });

  describe('quotations (S4-2 – S4-4)', () => {
    let quoteId: string;

    it('previews totals without saving anything', async () => {
      const before = await owner.query(`SELECT count(*)::int AS n FROM quotations`);
      const res = await A()
        .post('/api/v1/quotations/calculate', {
          customerId: customerA,
          lines: [{ itemId: itemA, quantity: '1' }],
        })
        .expect(200);
      expect(res.body.data).toMatchObject({
        subtotal: '1000.00',
        taxAmount: '50.00',
        totalAmount: '1050.00',
      });
      const after = await owner.query(`SELECT count(*)::int AS n FROM quotations`);
      expect(after.rows[0].n).toBe(before.rows[0].n);
    });

    it('creates a draft from item defaults (test pack A1)', async () => {
      const res = await A()
        .post('/api/v1/quotations', {
          customerId: customerA,
          lines: [{ itemId: itemA, quantity: '1' }],
        })
        .expect(201);
      quoteId = res.body.data.id;
      expect(res.body.data).toMatchObject({
        status: 'draft',
        quotationNumber: null,
        subtotal: '1000.0000',
        taxAmount: '50.0000',
        totalAmount: '1050.0000',
        version: 1,
        customer: { name: 'Desert Rose Hotels' },
      });
      expect(res.body.data.lines[0]).toMatchObject({
        description: 'Room booking',
        taxRate: '5.0000',
      });
      expect(res.body.data.expiryDate > res.body.data.quotationDate).toBe(true);
    });

    it('requires the current version to edit a draft', async () => {
      const lines = [
        { itemId: itemA, quantity: '1' },
        {
          description: 'Airport transfer (export)',
          quantity: '1',
          unitPrice: '500',
          taxCodeId: codes.ZR,
        },
      ];
      const missing = await A().patch(`/api/v1/quotations/${quoteId}`, { lines }).expect(428);
      expect(missing.body.error.code).toBe('VERSION_REQUIRED');
      const stale = await A().patch(`/api/v1/quotations/${quoteId}`, { lines }, 7).expect(409);
      expect(stale.body.error.code).toBe('VERSION_CONFLICT');

      const ok = await A().patch(`/api/v1/quotations/${quoteId}`, { lines }, 1).expect(200);
      // Test pack A6: 1,000 SR + 500 ZR → VAT 50, total 1,550.
      expect(ok.body.data).toMatchObject({
        subtotal: '1500.0000',
        taxAmount: '50.0000',
        totalAmount: '1550.0000',
        version: 2,
      });
    });

    it('numbers a quotation when it is sent and then locks it', async () => {
      const sent = await A().post(`/api/v1/quotations/${quoteId}/send`).expect(200);
      expect(sent.body.data).toMatchObject({ status: 'sent', quotationNumber: 'QUO-00001' });
      await A()
        .patch(`/api/v1/quotations/${quoteId}`, { notes: 'x' }, sent.body.data.version)
        .expect(409);
      await A().delete(`/api/v1/quotations/${quoteId}`).expect(409);
    });

    it('converts an accepted quotation into one draft invoice, once (QUO-008)', async () => {
      await A().post(`/api/v1/quotations/${quoteId}/convert`, {}, key()).expect(409);
      await A().post(`/api/v1/quotations/${quoteId}/accept`).expect(200);

      const k = key();
      const first = await A().post(`/api/v1/quotations/${quoteId}/convert`, {}, k).expect(201);
      expect(first.body.data).toMatchObject({
        status: 'draft',
        quotationId: quoteId,
        totalAmount: '1550.0000',
        customer: { id: customerA },
      });
      expect(first.body.data.lines).toHaveLength(2);

      const replay = await A().post(`/api/v1/quotations/${quoteId}/convert`, {}, k).expect(201);
      expect(replay.headers['idempotent-replayed']).toBe('true');
      expect(replay.body.data.id).toBe(first.body.data.id);

      const again = await A().post(`/api/v1/quotations/${quoteId}/convert`, {}, key()).expect(409);
      expect(again.body.error.code).toBe('DUPLICATE');
      const { rows } = await owner.query(
        `SELECT count(*)::int AS n FROM invoices WHERE quotation_id = $1`,
        [quoteId],
      );
      expect(rows[0].n).toBe(1);

      const quote = await A().get(`/api/v1/quotations/${quoteId}`).expect(200);
      expect(quote.body.data).toMatchObject({
        status: 'converted',
        convertedInvoiceId: first.body.data.id,
      });
    });

    it('rejects a reused idempotency key with a different body', async () => {
      const k = key();
      const q = (
        await A()
          .post('/api/v1/quotations', {
            customerId: customerA,
            lines: [{ itemId: itemA, quantity: '2' }],
          })
          .expect(201)
      ).body.data;
      await A().post(`/api/v1/quotations/${q.id}/send`).expect(200);
      await A().post(`/api/v1/quotations/${q.id}/accept`).expect(200);
      await A().post(`/api/v1/quotations/${q.id}/convert`, {}, k).expect(201);
      const res = await A()
        .post(`/api/v1/quotations/${q.id}/convert`, { invoiceDate: '2026-01-01' }, k)
        .expect(409);
      expect(res.body.error.code).toBe('IDEMPOTENCY_CONFLICT');
    });

    it('treats a sent quotation past its expiry date as expired', async () => {
      const q = (
        await A()
          .post('/api/v1/quotations', {
            customerId: customerA,
            lines: [{ itemId: itemA, quantity: '1' }],
          })
          .expect(201)
      ).body.data;
      await A().post(`/api/v1/quotations/${q.id}/send`).expect(200);
      await withoutGuards(
        'quotations',
        `UPDATE quotations SET quotation_date = '2025-01-01', expiry_date = '2025-01-31' WHERE id = $1`,
        [q.id],
      );

      const got = await A().get(`/api/v1/quotations/${q.id}`).expect(200);
      expect(got.body.data.status).toBe('expired');
      const res = await A().post(`/api/v1/quotations/${q.id}/accept`).expect(409);
      expect(res.body.error.code).toBe('QUOTATION_EXPIRED');
      const listed = await A().get('/api/v1/quotations?status=expired').expect(200);
      expect(listed.body.data.map((x: { id: string }) => x.id)).toContain(q.id);
    });

    it('refuses to send a draft whose expiry has passed', async () => {
      await A()
        .post('/api/v1/quotations', {
          customerId: customerA,
          quotationDate: '2025-01-01',
          expiryDate: '2025-01-10',
          lines: [{ itemId: itemA, quantity: '1' }],
        })
        .expect(201)
        .then((r) => A().post(`/api/v1/quotations/${r.body.data.id}/send`).expect(400));
    });
  });

  describe('invoices (S4-5 – S4-7)', () => {
    let invoiceId: string;

    it('creates a draft with the due date from the customer’s payment terms', async () => {
      const res = await A()
        .post('/api/v1/invoices', {
          customerId: customerA,
          lines: [{ itemId: itemA, quantity: '1' }],
        })
        .expect(201);
      invoiceId = res.body.data.id;
      const invoiceDate = res.body.data.invoiceDate as string;
      const due = new Date(`${invoiceDate}T00:00:00Z`);
      due.setUTCDate(due.getUTCDate() + 30);
      expect(res.body.data).toMatchObject({
        status: 'draft',
        invoiceNumber: null,
        dueDate: due.toISOString().slice(0, 10),
        totalAmount: '1050.0000',
        balanceDue: '1050.0000',
      });
    });

    it('never accepts totals from the client', async () => {
      await A()
        .post('/api/v1/invoices', {
          customerId: customerA,
          lines: [{ itemId: itemA, quantity: '1' }],
          totalAmount: '1',
        })
        .expect(400);
    });

    it('needs an Idempotency-Key to issue', async () => {
      const res = await A().post(`/api/v1/invoices/${invoiceId}/issue`).expect(400);
      expect(res.body.error.code).toBe('IDEMPOTENCY_KEY_REQUIRED');
    });

    it('issues: numbers, snapshots and posts output VAT (S4-6)', async () => {
      const k = key();
      const res = await A().post(`/api/v1/invoices/${invoiceId}/issue`, {}, k).expect(200);
      expect(res.body.data).toMatchObject({
        status: 'issued',
        invoiceNumber: 'INV-00001',
        isTaxInvoice: true,
        totalAmount: '1050.0000',
        customerSnapshot: { name: 'Desert Rose Hotels', taxRegistrationNumber: '100999888700003' },
        sellerSnapshot: { taxRegistrationNumber: '100200300400003' },
      });
      expect(res.body.data.issuedAt).toBeTruthy();

      const replay = await A().post(`/api/v1/invoices/${invoiceId}/issue`, {}, k).expect(200);
      expect(replay.headers['idempotent-replayed']).toBe('true');
      expect(replay.body.data.invoiceNumber).toBe('INV-00001');
      await A().post(`/api/v1/invoices/${invoiceId}/issue`, {}, key()).expect(409);

      const { rows } = await owner.query(
        `SELECT direction, tax_amount, taxable_amount FROM tax_transaction_lines WHERE source_id = $1`,
        [invoiceId],
      );
      expect(rows).toEqual([
        { direction: 'output', tax_amount: '50.0000', taxable_amount: '1000.0000' },
      ]);
    });

    it('locks issued invoices in the API and in the database (INV-006)', async () => {
      await A().patch(`/api/v1/invoices/${invoiceId}`, { notes: 'edit' }, 2).expect(409);
      await A().delete(`/api/v1/invoices/${invoiceId}`).expect(409);
      await expect(
        owner.query(`UPDATE invoices SET total_amount = 1 WHERE id = $1`, [invoiceId]),
      ).rejects.toMatchObject({ code: '55000' });
      await expect(
        owner.query(`DELETE FROM invoices WHERE id = $1`, [invoiceId]),
      ).rejects.toMatchObject({ code: '55000' });
      await expect(
        owner.query(`UPDATE invoice_items SET unit_price = 1 WHERE invoice_id = $1`, [invoiceId]),
      ).rejects.toMatchObject({ code: '55000' });
    });

    it('cancels with a reason, keeps the number and reverses VAT (INV-007)', async () => {
      await A().post(`/api/v1/invoices/${invoiceId}/cancel`, {}, key()).expect(400);
      const res = await A()
        .post(
          `/api/v1/invoices/${invoiceId}/cancel`,
          { reason: 'Issued to the wrong customer' },
          key(),
        )
        .expect(200);
      expect(res.body.data).toMatchObject({
        status: 'cancelled',
        invoiceNumber: 'INV-00001',
        cancelReason: 'Issued to the wrong customer',
      });
      const { rows } = await owner.query(
        `SELECT sum(tax_amount)::text AS vat FROM tax_transaction_lines WHERE source_id = $1`,
        [invoiceId],
      );
      expect(rows[0].vat).toBe('0.0000');
      await A()
        .post(`/api/v1/invoices/${invoiceId}/cancel`, { reason: 'again' }, key())
        .expect(409);
    });

    it('gives concurrent issues unique numbers with no gaps', async () => {
      const ids: string[] = [];
      for (let i = 0; i < 5; i++) {
        ids.push(
          (
            await A()
              .post('/api/v1/invoices', {
                customerId: customerA,
                lines: [{ itemId: itemA, quantity: '1' }],
              })
              .expect(201)
          ).body.data.id,
        );
      }
      const results = await Promise.all(
        ids.map((id) => A().post(`/api/v1/invoices/${id}/issue`, {}, key())),
      );
      expect(results.map((r) => r.status)).toEqual([200, 200, 200, 200, 200]);
      const numbers = results.map((r) => r.body.data.invoiceNumber).sort();
      expect(numbers).toEqual(['INV-00002', 'INV-00003', 'INV-00004', 'INV-00005', 'INV-00006']);
    });

    it('marks issued invoices past due as overdue', async () => {
      const id = (
        await A()
          .post('/api/v1/invoices', {
            customerId: customerA,
            invoiceDate: '2025-01-01',
            dueDate: '2025-01-31',
            lines: [{ itemId: itemA, quantity: '1' }],
          })
          .expect(201)
      ).body.data.id;
      await A().post(`/api/v1/invoices/${id}/issue`, {}, key()).expect(200);
      const got = await A().get(`/api/v1/invoices/${id}`).expect(200);
      expect(got.body.data.status).toBe('overdue');
      const overdue = await A().get('/api/v1/invoices?status=overdue').expect(200);
      expect(overdue.body.data.map((i: { id: string }) => i.id)).toEqual([id]);
      const issued = await A().get('/api/v1/invoices?status=issued').expect(200);
      expect(issued.body.data.map((i: { id: string }) => i.id)).not.toContain(id);
    });

    it('finds an invoice by its number (UX-008)', async () => {
      const res = await A().get('/api/v1/invoices?search=INV-00003').expect(200);
      expect(res.body.data.map((i: { invoiceNumber: string }) => i.invoiceNumber)).toEqual([
        'INV-00003',
      ]);
    });

    it('uses the rate in force on the invoice date (test pack A9)', async () => {
      const created = await A()
        .post('/api/v1/tax/codes', {
          code: 'T9',
          description: 'Test rate change',
          taxTreatment: 'standard',
          direction: 'sales',
          rate: '5',
          effectiveFrom: '2018-01-01',
        })
        .expect(201);
      await owner.query(`UPDATE tax_rates SET effective_to = '2025-12-31' WHERE tax_code_id = $1`, [
        created.body.data.id,
      ]);
      await owner.query(
        `INSERT INTO tax_rates (tax_code_id, rate, effective_from) VALUES ($1, 6, '2026-01-01')`,
        [created.body.data.id],
      );
      const line = [
        {
          description: 'Service',
          quantity: '1',
          unitPrice: '1000',
          taxCodeId: created.body.data.id,
        },
      ];
      const before = await A()
        .post('/api/v1/invoices/calculate', {
          customerId: customerA,
          invoiceDate: '2025-12-31',
          lines: line,
        })
        .expect(200);
      const after = await A()
        .post('/api/v1/invoices/calculate', {
          customerId: customerA,
          invoiceDate: '2026-01-01',
          lines: line,
        })
        .expect(200);
      expect(before.body.data.taxAmount).toBe('50.00');
      expect(after.body.data.taxAmount).toBe('60.00');
    });

    it('rejects an inactive customer', async () => {
      const c = (await A().post('/api/v1/customers', { name: 'Gone LLC' }).expect(201)).body.data;
      await A().patch(`/api/v1/customers/${c.id}`, { status: 'inactive' }).expect(200);
      const res = await A()
        .post('/api/v1/invoices', { customerId: c.id, lines: [{ itemId: itemA, quantity: '1' }] })
        .expect(400);
      expect(res.body.error.details[0].field).toBe('customerId');
    });
  });

  describe('VAT registration rules (test pack A8, VAT-005)', () => {
    it('stops an unregistered business charging VAT', async () => {
      const res = await B()
        .post('/api/v1/invoices', {
          customerId: customerB,
          lines: [
            { description: 'Design work', quantity: '1', unitPrice: '1000', taxCodeId: codes.SR },
          ],
        })
        .expect(400);
      expect(res.body.error.details[0].field).toBe('lines.0.taxCodeId');
    });

    it('issues a plain invoice with no VAT using the default out-of-scope code', async () => {
      const draft = await B()
        .post('/api/v1/invoices', {
          customerId: customerB,
          lines: [{ description: 'Design work', quantity: '1', unitPrice: '1000' }],
        })
        .expect(201);
      expect(draft.body.data).toMatchObject({ taxAmount: '0.0000', totalAmount: '1000.0000' });
      const issued = await B()
        .post(`/api/v1/invoices/${draft.body.data.id}/issue`, {}, key())
        .expect(200);
      expect(issued.body.data).toMatchObject({
        isTaxInvoice: false,
        invoiceNumber: 'INV-00001',
        sellerSnapshot: { taxRegistrationNumber: null },
      });
    });
  });

  describe('isolation and permissions', () => {
    let draftA: string;

    beforeAll(async () => {
      draftA = (
        await A()
          .post('/api/v1/invoices', {
            customerId: customerA,
            lines: [{ itemId: itemA, quantity: '1' }],
          })
          .expect(201)
      ).body.data.id;
    });

    it('hides one business’s invoices from another', async () => {
      await B().get(`/api/v1/invoices/${draftA}`).expect(404);
      await B().post(`/api/v1/invoices/${draftA}/issue`, {}, key()).expect(404);
      const list = await B().get('/api/v1/invoices').expect(200);
      expect(list.body.data.map((i: { id: string }) => i.id)).not.toContain(draftA);
    });

    it('refuses another business’s customer or item', async () => {
      const c = await B()
        .post('/api/v1/invoices', {
          customerId: customerA,
          lines: [{ description: 'x', quantity: '1', unitPrice: '1' }],
        })
        .expect(400);
      expect(c.body.error.details[0].field).toBe('customerId');
      const i = await B()
        .post('/api/v1/invoices', {
          customerId: customerB,
          lines: [{ itemId: itemA, quantity: '1' }],
        })
        .expect(400);
      expect(i.body.error.details[0].field).toBe('lines.0.itemId');
    });

    it('lets a Cashier view but not create invoices', async () => {
      await http()
        .post('/api/v1/auth/register')
        .set('Authorization', token('hana'))
        .send({ fullName: 'Hana' })
        .expect(201);
      await owner.query(
        `INSERT INTO tenant_memberships (tenant_id, user_id, role_id)
         SELECT $1, u.id, r.id FROM users u, roles r WHERE u.auth_provider_id = 'hana' AND r.tenant_id IS NULL AND r.code = 'cashier'`,
        [tenantA],
      );
      await as('hana', tenantA)
        .post('/api/v1/invoices', {
          customerId: customerA,
          lines: [{ itemId: itemA, quantity: '1' }],
        })
        .expect(403);
    });

    it('requires a verified email to issue (AUTH-004)', async () => {
      const unverified = token('farah', 'farah@example.test', false);
      const res = await http()
        .post(`/api/v1/invoices/${draftA}/issue`)
        .set('Authorization', unverified)
        .set('X-Tenant-Id', tenantA)
        .set('Idempotency-Key', key())
        .send({})
        .expect(403);
      expect(res.body.error.code).toBe('EMAIL_NOT_VERIFIED');
    });
  });
});
