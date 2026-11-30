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

describeWithDb('Banking: deposits, withdrawals, transfers and histories (Sprint 7)', () => {
  let app: INestApplication;
  let owner: Pool;
  let tenantA: string;
  let tenantB: string;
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
  const A = () => as('salma', tenantA);
  const B = () => as('tariq', tenantB);
  const balance = async (id: string) =>
    (await A().get(`/api/v1/bank-accounts/${id}`).expect(200)).body.data.balance;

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

  beforeAll(async () => {
    owner = ownerPool();
    await migrateTestDb(owner);
    await resetTestDb(owner);
    ({ app } = await createTestApp());
    tenantA = await registerAndCreate('salma', 'Salma Interiors');
    tenantB = await registerAndCreate('tariq', 'Tariq Garage');
    cashId = (await A().get('/api/v1/bank-accounts').expect(200)).body.data[0].id;
    bankId = (
      await A()
        .post('/api/v1/bank-accounts', {
          accountName: 'Mashreq Current',
          accountType: 'bank',
          openingBalance: '5000',
          openingBalanceDate: '2026-01-01',
        })
        .expect(201)
    ).body.data.id;
  });

  afterAll(async () => {
    await app?.close();
    await owner?.end();
  });

  describe('deposits, withdrawals and reversals (S7-2)', () => {
    let withdrawalId: string;

    it('records money in and out', async () => {
      await A()
        .post(
          '/api/v1/bank-transactions',
          {
            bankAccountId: bankId,
            type: 'deposit',
            amount: '1000',
            transactionDate: '2026-02-01',
            description: 'Owner capital',
          },
          key(),
        )
        .expect(201);
      const w = await A()
        .post(
          '/api/v1/bank-transactions',
          {
            bankAccountId: bankId,
            type: 'withdrawal',
            amount: '200',
            transactionDate: '2026-02-05',
            description: 'Bank charges',
          },
          key(),
        )
        .expect(201);
      withdrawalId = w.body.data.id;
      expect(w.body.data).toMatchObject({
        transactionType: 'withdrawal',
        direction: -1,
        amount: '200.0000',
      });
      expect(await balance(bankId)).toBe('5800.0000');
    });

    it('reverses a manual entry once, with an opposite entry', async () => {
      const r = await A()
        .post(
          `/api/v1/bank-transactions/${withdrawalId}/reverse`,
          { reason: 'Charge refunded' },
          key(),
        )
        .expect(200);
      expect(r.body.data).toMatchObject({
        transactionType: 'reversal',
        direction: 1,
        reversesId: withdrawalId,
      });
      expect(await balance(bankId)).toBe('6000.0000');
      await A()
        .post(`/api/v1/bank-transactions/${withdrawalId}/reverse`, { reason: 'again' }, key())
        .expect(409);
    });

    it('rejects bad amounts and unknown accounts', async () => {
      await A()
        .post(
          '/api/v1/bank-transactions',
          { bankAccountId: bankId, type: 'deposit', amount: '0', description: 'x' },
          key(),
        )
        .expect(400);
      await A()
        .post(
          '/api/v1/bank-transactions',
          { bankAccountId: bankId, type: 'deposit', amount: '1.234', description: 'xx' },
          key(),
        )
        .expect(400);
      await A()
        .post(
          '/api/v1/bank-transactions',
          { bankAccountId: randomUUID(), type: 'deposit', amount: '1', description: 'xx' },
          key(),
        )
        .expect(400);
    });

    it('keeps bank entries append-only for the app', async () => {
      const { rows } = await owner.query(
        `SELECT has_table_privilege('invoiceflow_app', 'bank_transactions', 'UPDATE') AS upd,
                has_table_privilege('invoiceflow_app', 'bank_transactions', 'DELETE') AS del`,
      );
      expect(rows[0]).toEqual({ upd: false, del: false });
    });
  });

  describe('transfers (S7-3)', () => {
    let transferId: string;

    it('moves money between accounts with both sides posted', async () => {
      const res = await A()
        .post(
          '/api/v1/bank-transfers',
          {
            sourceAccountId: bankId,
            destinationAccountId: cashId,
            amount: '1500',
            transferDate: '2026-02-10',
            reference: 'Petty cash',
          },
          key(),
        )
        .expect(201);
      transferId = res.body.data.id;
      expect(res.body.data).toMatchObject({
        transferNumber: 'TRF-00001',
        status: 'posted',
        amount: '1500.0000',
      });
      expect(await balance(bankId)).toBe('4500.0000');
      expect(await balance(cashId)).toBe('1500.0000');
      const legs = await A().get(`/api/v1/bank-transactions?search=TRF-00001`).expect(200);
      expect(
        legs.body.data.map((t: { transactionType: string }) => t.transactionType).sort(),
      ).toEqual(['transfer_in', 'transfer_out']);
    });

    it('refuses the same account twice or an unknown account', async () => {
      await A()
        .post(
          '/api/v1/bank-transfers',
          { sourceAccountId: bankId, destinationAccountId: bankId, amount: '1' },
          key(),
        )
        .expect(400);
      await A()
        .post(
          '/api/v1/bank-transfers',
          { sourceAccountId: bankId, destinationAccountId: randomUUID(), amount: '1' },
          key(),
        )
        .expect(400);
    });

    it('can’t reverse one leg on its own', async () => {
      const legs = await A().get(`/api/v1/bank-transactions?type=transfer_out`).expect(200);
      await A()
        .post(
          `/api/v1/bank-transactions/${legs.body.data[0].id}/reverse`,
          { reason: 'nope' },
          key(),
        )
        .expect(409);
    });

    it('voids a transfer, reversing both legs', async () => {
      await A()
        .post(`/api/v1/bank-transfers/${transferId}/void`, { reason: 'Wrong amount' }, key())
        .expect(200);
      expect(await balance(bankId)).toBe('6000.0000');
      expect(await balance(cashId)).toBe('0.0000');
      await A()
        .post(`/api/v1/bank-transfers/${transferId}/void`, { reason: 'again' }, key())
        .expect(409);
      await expect(
        owner.query(`DELETE FROM account_transfers WHERE id = $1`, [transferId]),
      ).rejects.toMatchObject({ code: '55000' });
    });
  });

  describe('account history with running balance (S7-4, S7-5)', () => {
    it('gives a running balance that continues across pages and reconciles', async () => {
      const page1 = await A()
        .get(`/api/v1/bank-accounts/${bankId}/transactions?pageSize=3`)
        .expect(200);
      const page2 = await A()
        .get(`/api/v1/bank-accounts/${bankId}/transactions?pageSize=3&page=2`)
        .expect(200);
      const all = [...page1.body.data.entries, ...page2.body.data.entries];
      expect(page1.body.data.pagination.total).toBe(all.length);
      expect(page1.body.data.openingBalance).toBe('5000.00');
      // Each running balance = previous + signed amount.
      let running = 5000;
      for (const e of all) {
        running += e.direction * Number(e.amount);
        expect(Number(e.balance)).toBeCloseTo(running, 2);
      }
      expect(page1.body.data.closingBalance).toBe('6000.00');
      expect(Number(await balance(bankId))).toBe(Number(page1.body.data.closingBalance));
    });

    it('filters by date with the right opening balance', async () => {
      const res = await A()
        .get(`/api/v1/bank-accounts/${bankId}/transactions?from=2026-02-05&to=2026-02-28`)
        .expect(200);
      expect(res.body.data).toMatchObject({
        openingBalance: '6000.00',
        totalOut: '1700.00',
        totalIn: '0.00',
        closingBalance: '4300.00',
      });
      expect(
        res.body.data.entries.map((e: { transactionDate: string }) => e.transactionDate),
      ).toEqual(['2026-02-05', '2026-02-10']);
      await A()
        .get(`/api/v1/bank-accounts/${bankId}/transactions?from=2026-03-01&to=2026-02-01`)
        .expect(400);
    });
  });

  describe('deactivating accounts (S7-1)', () => {
    it('asks for confirmation when the account still holds money', async () => {
      const res = await A()
        .patch(`/api/v1/bank-accounts/${bankId}`, { status: 'inactive' })
        .expect(409);
      expect(res.body.error.code).toBe('ACCOUNT_HAS_BALANCE');
      await A()
        .patch(`/api/v1/bank-accounts/${bankId}`, {
          status: 'inactive',
          confirmNonZeroBalance: true,
        })
        .expect(200);
      await A()
        .post(
          '/api/v1/bank-transactions',
          { bankAccountId: bankId, type: 'deposit', amount: '1', description: 'late' },
          key(),
        )
        .expect(400);
      await A().patch(`/api/v1/bank-accounts/${bankId}`, { status: 'active' }).expect(200);
    });

    it('deactivates an empty account without fuss', async () => {
      const empty = (
        await A()
          .post('/api/v1/bank-accounts', { accountName: 'Unused', accountType: 'bank' })
          .expect(201)
      ).body.data.id;
      await A().patch(`/api/v1/bank-accounts/${empty}`, { status: 'inactive' }).expect(200);
    });
  });

  describe('isolation and permissions', () => {
    it('keeps accounts and movements private', async () => {
      await B().get(`/api/v1/bank-accounts/${bankId}/transactions`).expect(404);
      const bCash = (await B().get('/api/v1/bank-accounts').expect(200)).body.data[0].id;
      await B()
        .post(
          '/api/v1/bank-transfers',
          { sourceAccountId: bCash, destinationAccountId: bankId, amount: '1' },
          key(),
        )
        .expect(400);
      const list = await B().get('/api/v1/bank-transactions').expect(200);
      expect(list.body.data).toEqual([]);
    });

    it('lets a Cashier record deposits but not transfers; a Sales User sees nothing', async () => {
      await addMember('umar', 'cashier');
      await addMember('vera', 'sales_user');
      await as('umar', tenantA)
        .post(
          '/api/v1/bank-transactions',
          { bankAccountId: cashId, type: 'deposit', amount: '50', description: 'Float' },
          key(),
        )
        .expect(201);
      await as('umar', tenantA)
        .post(
          '/api/v1/bank-transfers',
          { sourceAccountId: cashId, destinationAccountId: bankId, amount: '10' },
          key(),
        )
        .expect(403);
      await as('vera', tenantA).get('/api/v1/bank-transactions').expect(403);
    });
  });
});
