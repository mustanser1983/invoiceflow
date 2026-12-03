import { INestApplication } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import request from 'supertest';
import { adminToken, token } from './support/fake-auth.provider.js';
import {
  createTestApp,
  describeWithDb,
  migrateTestDb,
  ownerPool,
  resetTestDb,
} from './support/test-app.js';

describeWithDb('Subscriptions and Super Admin (Sprint 9)', () => {
  let app: INestApplication;
  let owner: Pool;
  let tenantA: string;
  let tenantB: string;
  let subA: string;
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
    };
  };
  const A = () => as('amal', tenantA);
  const admin = {
    get: (url: string) =>
      http().get(`/api/v1/admin${url}`).set('Authorization', adminToken('root')),
    post: (url: string, body: object = {}) =>
      http().post(`/api/v1/admin${url}`).set('Authorization', adminToken('root')).send(body),
    patch: (url: string, body: object) =>
      http().patch(`/api/v1/admin${url}`).set('Authorization', adminToken('root')).send(body),
  };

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

  /** Moves a subscription's dates by `days` (owner SQL, as if time had passed). */
  async function age(tenantId: string, days: number) {
    await owner.query(
      `UPDATE subscriptions SET start_date = start_date - $2::int, trial_end_date = trial_end_date - $2::int,
              current_period_start = current_period_start - $2::int, current_period_end = current_period_end - $2::int
       WHERE tenant_id = $1`,
      [tenantId, days],
    );
  }

  beforeAll(async () => {
    owner = ownerPool();
    await migrateTestDb(owner);
    await resetTestDb(owner);
    ({ app } = await createTestApp());
    tenantA = await registerAndCreate('amal', 'Amal Bakery');
    tenantB = await registerAndCreate('badr', 'Badr Logistics');
    // Bootstrap the first Super Admin directly in the database (documented in the API doc).
    await owner.query(
      `INSERT INTO platform_admins (auth_provider, auth_provider_id, email, full_name) VALUES ('firebase-admin', 'root', 'root@invoiceflow.test', 'Root Admin')`,
    );
  });

  afterAll(async () => {
    await app?.close();
    await owner?.end();
  });

  describe('tenant side (SUB-001 – SUB-008)', () => {
    it('starts every new business on a 14-day free trial', async () => {
      const res = await A().get('/api/v1/subscription').expect(200);
      subA = res.body.data.id;
      expect(res.body.data).toMatchObject({
        status: 'trialing',
        plan: { code: 'trial' },
        limits: { max_users: { limit: 3 }, max_invoices_month: { limit: 20 } },
        usage: { users: 1, pendingInvitations: 0, invoicesThisMonth: 0 },
      });
      const days =
        (Date.parse(res.body.data.trialEndDate) - Date.parse(res.body.data.startDate)) / 86_400_000;
      expect(days).toBe(14);
    });

    it('offers the paid plans with their limits', async () => {
      const res = await A().get('/api/v1/subscription/plans').expect(200);
      expect(res.body.data.map((p: { code: string }) => p.code)).toEqual([
        'starter',
        'professional',
        'enterprise',
      ]);
    });

    it('lets the owner ask to change plan', async () => {
      const plans = (await A().get('/api/v1/subscription/plans').expect(200)).body.data;
      await A()
        .post('/api/v1/subscription/change-request', {
          planId: plans[0].id,
          billingCycle: 'annual',
          note: 'Please activate',
        })
        .expect(201);
      const res = await admin.get('/subscription-requests').expect(200);
      expect(res.body.data).toEqual([
        expect.objectContaining({
          tenantId: tenantA,
          billingCycle: 'annual',
          note: 'Please activate',
        }),
      ]);
    });
  });

  describe('admin sign-in (S9-1)', () => {
    it('refuses missing tokens, tenant tokens and tokens without MFA', async () => {
      await http().get('/api/v1/admin/me').expect(401);
      await http().get('/api/v1/admin/me').set('Authorization', token('amal')).expect(401);
      const noMfa = await http()
        .get('/api/v1/admin/me')
        .set('Authorization', adminToken('root', false))
        .expect(403);
      expect(noMfa.body.error.code).toBe('MFA_REQUIRED');
      const stranger = await http()
        .get('/api/v1/admin/me')
        .set('Authorization', adminToken('stranger'))
        .expect(403);
      expect(stranger.body.error.code).toBe('NOT_ADMIN');
    });

    it('refuses admin tokens on the business API', async () => {
      await http().get('/api/v1/auth/me').set('Authorization', adminToken('root')).expect(401);
    });

    it('identifies the admin', async () => {
      const res = await admin.get('/me').expect(200);
      expect(res.body.data).toMatchObject({
        email: 'root@invoiceflow.test',
        fullName: 'Root Admin',
      });
    });

    it('runs as a database role that cannot read business documents', async () => {
      const client = await owner.connect();
      try {
        await client.query('BEGIN');
        await client.query('SET LOCAL ROLE invoiceflow_admin');
        await expect(client.query('SELECT count(*) FROM customers')).rejects.toMatchObject({
          code: '42501',
        });
      } finally {
        await client.query('ROLLBACK');
        client.release();
      }
    });
  });

  describe('tenant management (S9-2, AUD-004)', () => {
    it('lists businesses with plan and status', async () => {
      const res = await admin.get('/tenants?search=Amal').expect(200);
      expect(res.body.data).toEqual([
        expect.objectContaining({
          id: tenantA,
          legalName: 'Amal Bakery',
          members: 1,
          subscription: expect.objectContaining({ plan: 'trial', status: 'trialing' }),
        }),
      ]);
    });

    it('needs a reason to open a business, and audits it', async () => {
      await admin.get(`/tenants/${tenantA}`).expect(400);
      const res = await admin
        .get(`/tenants/${tenantA}?reason=${encodeURIComponent('Support ticket 4411')}`)
        .expect(200);
      expect(res.body.data.owners).toEqual([
        expect.objectContaining({ email: 'amal@example.test' }),
      ]);
      const { rows } = await owner.query(
        `SELECT actor_type, reason FROM audit_logs WHERE action = 'admin.tenant_viewed' AND entity_id = $1`,
        [tenantA],
      );
      expect(rows).toEqual([{ actor_type: 'super_admin', reason: 'Support ticket 4411' }]);
    });

    it('suspends a business: reads and exports work, changes do not (SUB-005, SUB-006)', async () => {
      await admin
        .patch(`/tenants/${tenantA}/status`, { status: 'suspended', reason: 'Fraud review' })
        .expect(200);
      const blocked = await A().post('/api/v1/customers', { name: 'New Client' }).expect(402);
      expect(blocked.body.error.code).toBe('SUBSCRIPTION_INACTIVE');
      await A().get('/api/v1/customers').expect(200);
      await A().get('/api/v1/reports/sales?format=xlsx').expect(200);
      // Asking to renew is still allowed.
      const plans = (await A().get('/api/v1/subscription/plans').expect(200)).body.data;
      await A()
        .post('/api/v1/subscription/change-request', {
          planId: plans[1].id,
          billingCycle: 'monthly',
        })
        .expect(201);

      await admin
        .patch(`/tenants/${tenantA}/status`, { status: 'active', reason: 'Review cleared' })
        .expect(200);
      await A().post('/api/v1/customers', { name: 'New Client' }).expect(201);
    });
  });

  describe('trial expiry and payments (S9-4, S9-5)', () => {
    it('keeps working in the grace period, then suspends', async () => {
      await age(tenantA, 17); // trial ended 3 days ago: within the 7-day grace period
      expect((await A().get('/api/v1/subscription').expect(200)).body.data.status).toBe('past_due');
      await A().post('/api/v1/customers', { name: 'Grace Client' }).expect(201);

      await age(tenantA, 10); // trial ended 13 days ago
      expect((await A().get('/api/v1/subscription').expect(200)).body.data.status).toBe(
        'suspended',
      );
      await A().post('/api/v1/customers', { name: 'Too Late' }).expect(402);
    });

    it('persists lifecycle changes when the job runs, idempotently', async () => {
      const first = await admin.post('/jobs/subscription-lifecycle').expect(200);
      expect(first.body.data.changed).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ tenantId: tenantA, from: 'trialing', to: 'suspended' }),
        ]),
      );
      const second = await admin.post('/jobs/subscription-lifecycle').expect(200);
      expect(second.body.data.changed).toEqual([]);
    });

    it('reactivates on a recorded payment for one billing period', async () => {
      const plans = (await admin.get('/plans').expect(200)).body.data;
      const starter = plans.find((p: { code: string }) => p.code === 'starter');
      const res = await admin
        .post(`/subscriptions/${subA}/payments`, {
          amount: '49',
          paymentReference: 'TT-2026-001',
          planId: starter.id,
          billingCycle: 'monthly',
        })
        .expect(201);
      expect(res.body.data.subscription).toMatchObject({
        status: 'active',
        planId: starter.id,
        billingCycle: 'monthly',
      });
      const sub = (await A().get('/api/v1/subscription').expect(200)).body.data;
      expect(sub).toMatchObject({ status: 'active', plan: { code: 'starter' } });
      expect(sub.payments).toEqual([
        expect.objectContaining({ paymentReference: 'TT-2026-001', amount: '49.0000' }),
      ]);
      await A().post('/api/v1/customers', { name: 'Paid Client' }).expect(201);
    });
  });

  describe('plans and limits (S9-3, S9-7)', () => {
    it('enforces a plan’s user and invoice limits', async () => {
      const tiny = await admin
        .post('/plans', {
          code: 'tiny_test',
          planName: 'Tiny (test)',
          monthlyPrice: '1',
          annualPrice: '10',
          features: [
            { featureCode: 'max_users', featureLimit: 1 },
            { featureCode: 'max_invoices_month', featureLimit: 1 },
          ],
        })
        .expect(201);
      await admin
        .post('/plans', {
          code: 'tiny_test',
          planName: 'Again',
          monthlyPrice: '1',
          annualPrice: '1',
        })
        .expect(409);
      await admin
        .patch(`/subscriptions/${subA}`, { planId: tiny.body.data.id, reason: 'Limit test' })
        .expect(200);

      const roles = (await A().get('/api/v1/roles').expect(200)).body.data;
      const res = await A()
        .post('/api/v1/users/invite', { email: 'second@example.test', roleId: roles[0].id })
        .expect(402);
      expect(res.body.error.code).toBe('PLAN_LIMIT_REACHED');

      const customer = (await A().post('/api/v1/customers', { name: 'Limit Client' }).expect(201))
        .body.data.id;
      const issue = async () => {
        const draft = await A()
          .post('/api/v1/invoices', {
            customerId: customer,
            lines: [{ description: 'x', quantity: '1', unitPrice: '10' }],
          })
          .expect(201);
        return A().post(`/api/v1/invoices/${draft.body.data.id}/issue`, {}, key());
      };
      expect((await issue()).status).toBe(200);
      const second = await issue();
      expect(second.status).toBe(402);
      expect(second.body.error.code).toBe('PLAN_LIMIT_REACHED');
    });

    it('stops offering a retired plan', async () => {
      const plans = (await admin.get('/plans').expect(200)).body.data;
      const enterprise = plans.find((p: { code: string }) => p.code === 'enterprise');
      await admin.patch(`/plans/${enterprise.id}`, { status: 'retired' }).expect(200);
      const offered = (await as('badr', tenantB).get('/api/v1/subscription/plans').expect(200)).body
        .data;
      expect(offered.map((p: { code: string }) => p.code)).not.toContain('enterprise');
      await admin.patch(`/plans/${enterprise.id}`, { status: 'active' }).expect(200);
    });
  });

  describe('platform overview (S9-9)', () => {
    it('summarises the platform and its audit trail', async () => {
      const dash = await admin.get('/dashboard').expect(200);
      expect(dash.body.data.tenants.active).toBeGreaterThanOrEqual(2);
      expect(dash.body.data.subscriptionsByStatus.active).toBe(1);
      expect(Number(dash.body.data.estimatedMrr)).toBeGreaterThan(0);
      const logs = await admin.get('/audit-logs?actorType=super_admin').expect(200);
      expect(logs.body.data.map((l: { action: string }) => l.action)).toEqual(
        expect.arrayContaining([
          'admin.tenant_suspended',
          'admin.subscription_payment_recorded',
          'admin.plan_created',
        ]),
      );
    });

    it('adds another admin', async () => {
      await admin
        .post('/admins', {
          authProviderId: 'second-admin',
          email: 'ops@invoiceflow.test',
          fullName: 'Ops Admin',
        })
        .expect(201);
      await http()
        .get('/api/v1/admin/me')
        .set('Authorization', adminToken('second-admin'))
        .expect(200);
    });
  });
});
