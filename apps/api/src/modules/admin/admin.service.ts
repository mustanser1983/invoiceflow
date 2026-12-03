import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { and, asc, count, desc, eq, ilike, ne, or, sql, type SQL } from 'drizzle-orm';
import {
  auditLogs,
  planFeatures,
  platformAdmins,
  subscriptionPayments,
  subscriptionPlans,
  subscriptionRequests,
  subscriptions,
  tenantMemberships,
  tenants,
} from '../../infrastructure/db/schema/index.js';
import { fmt, m } from '../../common/money.js';
import { likePattern, Paginated } from '../../common/pagination.js';
import { isUniqueViolation } from '../../common/pg-errors.js';
import { todayIn } from '../sales/dates.js';
import { effectiveStatus, nextPeriodStart, periodEnd } from '../subscriptions/lifecycle.js';
import { usage } from '../subscriptions/subscriptions.service.js';
import { adminAudit, adminCtx } from './admin-context.js';
import type {
  CreateAdminInput,
  CreatePlanInput,
  ListAuditQuery,
  ListRequestsQuery,
  ListSubscriptionsQuery,
  ListTenantsQuery,
  RecordPaymentInput,
  TenantStatusInput,
  UpdatePlanInput,
  UpdateRequestInput,
  UpdateSubscriptionInput,
  ViewTenantQuery,
} from './admin.dto.js';

/** The platform runs on UAE time (PRD: UAE first). */
const PLATFORM_TZ = 'Asia/Dubai';
const today = () => todayIn(PLATFORM_TZ);

const notFound = (what: string) =>
  new NotFoundException({ code: 'NOT_FOUND', message: `${what} not found` });

/** Super Admin operations (PRD §2.1, S9-2 – S9-9). Every change is audited. */
@Injectable()
export class AdminService {
  me() {
    return adminCtx().admin;
  }

  /** S9-9: platform figures. MRR counts annual plans as a twelfth per month. */
  async dashboard() {
    const { tx } = adminCtx();
    const day = today();
    const tenantStatus = await tx
      .select({ status: tenants.status, n: count() })
      .from(tenants)
      .groupBy(tenants.status);
    const subs = await tx
      .select({ sub: subscriptions, plan: subscriptionPlans })
      .from(subscriptions)
      .innerJoin(subscriptionPlans, eq(subscriptionPlans.id, subscriptions.planId))
      .where(ne(subscriptions.status, 'cancelled'));
    const byStatus: Record<string, number> = {};
    const byPlan: Record<string, number> = {};
    let mrr = m(0);
    for (const { sub, plan } of subs) {
      const status = effectiveStatus(sub, day);
      byStatus[status] = (byStatus[status] ?? 0) + 1;
      byPlan[plan.code] = (byPlan[plan.code] ?? 0) + 1;
      if (status === 'active' || status === 'past_due') {
        mrr = mrr.plus(
          sub.billingCycle === 'annual' ? m(plan.annualPrice).dividedBy(12) : plan.monthlyPrice,
        );
      }
    }
    const [{ signups } = { signups: 0 }] = await tx
      .select({ signups: count() })
      .from(tenants)
      .where(sql`${tenants.createdAt} >= now() - interval '30 days'`);
    const [{ users } = { users: 0 }] = await tx
      .select({ users: sql<number>`count(DISTINCT ${tenantMemberships.userId})::int` })
      .from(tenantMemberships)
      .where(eq(tenantMemberships.status, 'active'));
    const [{ openRequests } = { openRequests: 0 }] = await tx
      .select({ openRequests: count() })
      .from(subscriptionRequests)
      .where(eq(subscriptionRequests.status, 'open'));
    return {
      asOf: day,
      tenants: Object.fromEntries(tenantStatus.map((r) => [r.status, r.n])),
      subscriptionsByStatus: byStatus,
      subscriptionsByPlan: byPlan,
      estimatedMrr: fmt(mrr),
      currency: 'AED',
      signupsLast30Days: signups,
      activeUsers: users,
      openSubscriptionRequests: openRequests,
    };
  }

  /** S9-2: businesses with their plan and today's subscription status. No business data. */
  async listTenants(query: ListTenantsQuery) {
    const { tx } = adminCtx();
    const filters: SQL[] = [];
    if (query.status) filters.push(eq(tenants.status, query.status));
    if (query.search) {
      const p = likePattern(query.search);
      filters.push(
        or(
          ilike(tenants.legalName, p),
          ilike(tenants.tradingName, p),
          ilike(sql`${tenants.email}::text`, p),
        )!,
      );
    }
    const where = filters.length ? and(...filters) : undefined;
    const [{ total } = { total: 0 }] = await tx
      .select({ total: count() })
      .from(tenants)
      .where(where);
    const rows = await tx
      .select({
        id: tenants.id,
        legalName: tenants.legalName,
        tradingName: tenants.tradingName,
        status: tenants.status,
        createdAt: tenants.createdAt,
        onboardingCompletedAt: tenants.onboardingCompletedAt,
        sub: subscriptions,
        planCode: subscriptionPlans.code,
        members: sql<number>`(SELECT count(*)::int FROM tenant_memberships m WHERE m.tenant_id = ${tenants.id} AND m.status = 'active')`,
      })
      .from(tenants)
      .leftJoin(
        subscriptions,
        and(eq(subscriptions.tenantId, tenants.id), ne(subscriptions.status, 'cancelled')),
      )
      .leftJoin(subscriptionPlans, eq(subscriptionPlans.id, subscriptions.planId))
      .where(where)
      .orderBy(desc(tenants.createdAt))
      .limit(query.pageSize)
      .offset((query.page - 1) * query.pageSize);
    const day = today();
    return Paginated.of(
      rows.map(({ sub, ...r }) => ({
        ...r,
        subscription: sub
          ? {
              id: sub.id,
              plan: r.planCode,
              status: effectiveStatus(sub, day),
              currentPeriodEnd: sub.currentPeriodEnd,
              trialEndDate: sub.trialEndDate,
            }
          : null,
      })),
      total,
      query.page,
      query.pageSize,
    );
  }

  /** One business in detail, with usage. Needs a reason and is audited (AUD-004). */
  async getTenant(id: string, query: ViewTenantQuery) {
    const { tx } = adminCtx();
    const [tenant] = await tx.select().from(tenants).where(eq(tenants.id, id)).limit(1);
    if (!tenant) throw notFound('Business');
    const owners = await tx.execute<{ full_name: string; email: string }>(sql`
      SELECT u.full_name, u.email FROM tenant_memberships m JOIN users u ON u.id = m.user_id
      WHERE m.tenant_id = ${id} AND m.is_owner AND m.status = 'active'`);
    const subs = await tx
      .select({ sub: subscriptions, plan: subscriptionPlans })
      .from(subscriptions)
      .innerJoin(subscriptionPlans, eq(subscriptionPlans.id, subscriptions.planId))
      .where(eq(subscriptions.tenantId, id))
      .orderBy(desc(subscriptions.createdAt));
    const payments = await tx
      .select()
      .from(subscriptionPayments)
      .where(eq(subscriptionPayments.tenantId, id))
      .orderBy(desc(subscriptionPayments.paymentDate));
    const day = todayIn(tenant.timezone);
    await adminAudit({
      action: 'admin.tenant_viewed',
      entityType: 'tenant',
      entityId: id,
      entityRef: tenant.legalName,
      tenantId: id,
      reason: query.reason,
    });
    return {
      tenant,
      owners: owners.rows,
      subscriptions: subs.map(({ sub, plan }) => ({
        ...sub,
        plan: { id: plan.id, code: plan.code, name: plan.planName },
        effectiveStatus: effectiveStatus(sub, day),
      })),
      payments,
      usage: await usage(tx, id, day, tenant.timezone),
    };
  }

  /** S9-2 / SUB-005: suspending stops all changes; reading and exporting still work. */
  async setTenantStatus(id: string, input: TenantStatusInput) {
    const { tx } = adminCtx();
    const [before] = await tx
      .select({ status: tenants.status, legalName: tenants.legalName })
      .from(tenants)
      .where(eq(tenants.id, id))
      .limit(1);
    if (!before) throw notFound('Business');
    if (before.status === 'closed') {
      throw new ConflictException({
        code: 'INVALID_STATE_TRANSITION',
        message: 'A closed business cannot be changed here',
      });
    }
    await tx.update(tenants).set({ status: input.status }).where(eq(tenants.id, id));
    await adminAudit({
      action: input.status === 'suspended' ? 'admin.tenant_suspended' : 'admin.tenant_reactivated',
      entityType: 'tenant',
      entityId: id,
      entityRef: before.legalName,
      tenantId: id,
      reason: input.reason,
      before: { status: before.status },
      after: { status: input.status },
    });
    return { id, status: input.status };
  }

  async listSubscriptions(query: ListSubscriptionsQuery) {
    const { tx } = adminCtx();
    const rows = await tx
      .select({ sub: subscriptions, plan: subscriptionPlans, tenantName: tenants.legalName })
      .from(subscriptions)
      .innerJoin(subscriptionPlans, eq(subscriptionPlans.id, subscriptions.planId))
      .innerJoin(tenants, eq(tenants.id, subscriptions.tenantId))
      .where(query.planCode ? eq(subscriptionPlans.code, query.planCode) : undefined)
      .orderBy(asc(subscriptions.currentPeriodEnd));
    const day = today();
    const all = rows
      .map(({ sub, plan, tenantName }) => ({
        id: sub.id,
        tenantId: sub.tenantId,
        tenantName,
        plan: { id: plan.id, code: plan.code, name: plan.planName },
        billingCycle: sub.billingCycle,
        storedStatus: sub.status,
        status: effectiveStatus(sub, day),
        trialEndDate: sub.trialEndDate,
        currentPeriodEnd: sub.currentPeriodEnd,
      }))
      .filter((s) => !query.status || s.status === query.status);
    const start = (query.page - 1) * query.pageSize;
    return Paginated.of(
      all.slice(start, start + query.pageSize),
      all.length,
      query.page,
      query.pageSize,
    );
  }

  /** Change plan or cycle, extend a trial, change the grace period, or suspend/cancel. */
  async updateSubscription(id: string, input: UpdateSubscriptionInput) {
    const { tx } = adminCtx();
    const [sub] = await tx
      .select()
      .from(subscriptions)
      .where(eq(subscriptions.id, id))
      .for('update');
    if (!sub) throw notFound('Subscription');
    if (input.planId) await this.activePlan(input.planId);
    if (input.trialEndDate && sub.status !== 'trialing') {
      throw new BadRequestException({
        code: 'VALIDATION_ERROR',
        message: 'Only a trial can be extended',
      });
    }
    const set = {
      ...(input.planId && { planId: input.planId }),
      ...(input.billingCycle && { billingCycle: input.billingCycle }),
      ...(input.graceDays !== undefined && { graceDays: input.graceDays }),
      ...(input.trialEndDate && {
        trialEndDate: input.trialEndDate,
        currentPeriodEnd: input.trialEndDate,
      }),
      ...(input.status && { status: input.status }),
      ...(input.status === 'cancelled' && { cancelledAt: sql`now()` }),
    };
    const [after] = await tx
      .update(subscriptions)
      .set(set)
      .where(eq(subscriptions.id, id))
      .returning();
    await adminAudit({
      action: 'admin.subscription_updated',
      entityType: 'subscription',
      entityId: id,
      tenantId: sub.tenantId,
      reason: input.reason,
      before: Object.fromEntries(
        Object.keys(set).map((k) => [k, (sub as Record<string, unknown>)[k]]),
      ),
      after: Object.fromEntries(
        Object.keys(set).map((k) => [k, (after as Record<string, unknown>)[k]]),
      ),
    });
    return after!;
  }

  /**
   * S9-5 / SUB-007: records a payment confirmed outside Invoiceflow and activates (or extends)
   * the subscription for one billing period.
   */
  async recordPayment(subscriptionId: string, input: RecordPaymentInput) {
    const { tx, admin } = adminCtx();
    const [sub] = await tx
      .select()
      .from(subscriptions)
      .where(eq(subscriptions.id, subscriptionId))
      .for('update');
    if (!sub) throw notFound('Subscription');
    if (sub.status === 'cancelled') {
      throw new ConflictException({
        code: 'INVALID_STATE_TRANSITION',
        message: 'This subscription is cancelled',
      });
    }
    const [tenant] = await tx
      .select({ timezone: tenants.timezone, legalName: tenants.legalName })
      .from(tenants)
      .where(eq(tenants.id, sub.tenantId));
    const day = todayIn(tenant!.timezone);
    const plan = await this.activePlan(input.planId ?? sub.planId, { allowTrial: false });
    const cycle = input.billingCycle ?? sub.billingCycle;
    const start = nextPeriodStart(sub, day);
    const end = periodEnd(start, cycle);

    const [payment] = await tx
      .insert(subscriptionPayments)
      .values({
        tenantId: sub.tenantId,
        subscriptionId,
        planId: plan.id,
        billingCycle: cycle,
        amount: input.amount,
        currencyCode: plan.currencyCode,
        paymentReference: input.paymentReference,
        paymentDate: input.paymentDate ?? day,
        periodStart: start,
        periodEnd: end,
        recordedBy: admin.id,
      })
      .returning();
    const [after] = await tx
      .update(subscriptions)
      .set({
        planId: plan.id,
        billingCycle: cycle,
        status: 'active',
        currentPeriodStart: start,
        currentPeriodEnd: end,
      })
      .where(eq(subscriptions.id, subscriptionId))
      .returning();
    await adminAudit({
      action: 'admin.subscription_payment_recorded',
      entityType: 'subscription',
      entityId: subscriptionId,
      entityRef: tenant!.legalName,
      tenantId: sub.tenantId,
      after: {
        amount: input.amount,
        plan: plan.code,
        cycle,
        periodStart: start,
        periodEnd: end,
        reference: input.paymentReference,
      },
    });
    return { payment, subscription: after };
  }

  async listPlans() {
    const { tx } = adminCtx();
    const plans = await tx
      .select()
      .from(subscriptionPlans)
      .orderBy(asc(subscriptionPlans.sortOrder));
    const features = await tx.select().from(planFeatures);
    return plans.map((p) => ({ ...p, features: features.filter((f) => f.planId === p.id) }));
  }

  async createPlan(input: CreatePlanInput) {
    const { tx } = adminCtx();
    const { features, ...plan } = input;
    let created;
    try {
      [created] = await tx
        .insert(subscriptionPlans)
        .values({ ...plan, description: plan.description ?? null })
        .returning();
    } catch (err) {
      if (isUniqueViolation(err, 'subscription_plans_code_unique')) {
        throw new ConflictException({
          code: 'DUPLICATE',
          message: `Plan ${input.code} already exists`,
        });
      }
      throw err;
    }
    if (features.length)
      await tx.insert(planFeatures).values(features.map((f) => ({ ...f, planId: created!.id })));
    await adminAudit({
      action: 'admin.plan_created',
      entityType: 'subscription_plan',
      entityId: created!.id,
      entityRef: created!.code,
      after: { ...input },
    });
    return (await this.listPlans()).find((p) => p.id === created!.id);
  }

  /** Price changes apply to the next payment; existing paid periods are not touched. */
  async updatePlan(id: string, input: UpdatePlanInput) {
    const { tx } = adminCtx();
    const [before] = await tx
      .select()
      .from(subscriptionPlans)
      .where(eq(subscriptionPlans.id, id))
      .limit(1);
    if (!before) throw notFound('Plan');
    const { features, ...fields } = input;
    if (Object.keys(fields).length)
      await tx.update(subscriptionPlans).set(fields).where(eq(subscriptionPlans.id, id));
    if (features) {
      await tx.delete(planFeatures).where(eq(planFeatures.planId, id));
      if (features.length)
        await tx.insert(planFeatures).values(features.map((f) => ({ ...f, planId: id })));
    }
    await adminAudit({
      action: 'admin.plan_updated',
      entityType: 'subscription_plan',
      entityId: id,
      entityRef: before.code,
      before: Object.fromEntries(
        Object.keys(fields).map((k) => [k, (before as Record<string, unknown>)[k]]),
      ),
      after: { ...input },
    });
    return (await this.listPlans()).find((p) => p.id === id);
  }

  async listRequests(query: ListRequestsQuery) {
    const { tx } = adminCtx();
    return tx
      .select({
        id: subscriptionRequests.id,
        tenantId: subscriptionRequests.tenantId,
        tenantName: tenants.legalName,
        plan: subscriptionPlans.planName,
        planId: subscriptionRequests.planId,
        billingCycle: subscriptionRequests.billingCycle,
        note: subscriptionRequests.note,
        status: subscriptionRequests.status,
        createdAt: subscriptionRequests.createdAt,
      })
      .from(subscriptionRequests)
      .innerJoin(tenants, eq(tenants.id, subscriptionRequests.tenantId))
      .innerJoin(subscriptionPlans, eq(subscriptionPlans.id, subscriptionRequests.planId))
      .where(eq(subscriptionRequests.status, query.status))
      .orderBy(asc(subscriptionRequests.createdAt));
  }

  async updateRequest(id: string, input: UpdateRequestInput) {
    const { tx, admin } = adminCtx();
    const [row] = await tx
      .update(subscriptionRequests)
      .set({ status: input.status, handledBy: admin.id, handledAt: sql`now()` })
      .where(and(eq(subscriptionRequests.id, id), eq(subscriptionRequests.status, 'open')))
      .returning();
    if (!row) throw notFound('Open request');
    await adminAudit({
      action: `admin.subscription_request_${input.status}`,
      entityType: 'subscription_request',
      entityId: id,
      tenantId: row.tenantId,
    });
    return row;
  }

  /** S9-9: audit trail across the platform. */
  async auditLogs(query: ListAuditQuery) {
    const { tx } = adminCtx();
    const filters: SQL[] = [];
    if (query.tenantId) filters.push(eq(auditLogs.tenantId, query.tenantId));
    if (query.actorType) filters.push(eq(auditLogs.actorType, query.actorType));
    if (query.action) filters.push(ilike(auditLogs.action, likePattern(query.action)));
    const where = filters.length ? and(...filters) : undefined;
    const [{ total } = { total: 0 }] = await tx
      .select({ total: count() })
      .from(auditLogs)
      .where(where);
    const rows = await tx
      .select({
        id: auditLogs.id,
        tenantId: auditLogs.tenantId,
        actorType: auditLogs.actorType,
        actorId: auditLogs.actorId,
        action: auditLogs.action,
        entityType: auditLogs.entityType,
        entityId: auditLogs.entityId,
        entityRef: auditLogs.entityRef,
        reason: auditLogs.reason,
        createdAt: auditLogs.createdAt,
      })
      .from(auditLogs)
      .where(where)
      .orderBy(desc(auditLogs.createdAt))
      .limit(query.pageSize)
      .offset((query.page - 1) * query.pageSize);
    return Paginated.of(rows, total, query.page, query.pageSize);
  }

  /**
   * SUB-003 / S9-4: saves today's effective status on every subscription (trial ended → past
   * due → suspended). Access checks already use the effective status, so this keeps stored
   * data and reports in step; safe to run any number of times.
   */
  async runLifecycle() {
    const { tx } = adminCtx();
    const rows = await tx
      .select({ sub: subscriptions, timezone: tenants.timezone })
      .from(subscriptions)
      .innerJoin(tenants, eq(tenants.id, subscriptions.tenantId))
      .where(sql`${subscriptions.status} IN ('trialing','active','past_due')`);
    const changes: { id: string; tenantId: string; from: string; to: string }[] = [];
    for (const { sub, timezone } of rows) {
      const next = effectiveStatus(sub, todayIn(timezone));
      if (next !== sub.status) {
        await tx.update(subscriptions).set({ status: next }).where(eq(subscriptions.id, sub.id));
        changes.push({ id: sub.id, tenantId: sub.tenantId, from: sub.status, to: next });
      }
    }
    await adminAudit({
      action: 'admin.subscription_lifecycle_run',
      entityType: 'subscription',
      after: { checked: rows.length, changed: changes.length },
    });
    return { checked: rows.length, changed: changes };
  }

  async listAdmins() {
    const { tx } = adminCtx();
    return tx
      .select({
        id: platformAdmins.id,
        email: platformAdmins.email,
        fullName: platformAdmins.fullName,
        status: platformAdmins.status,
        lastSeenAt: platformAdmins.lastSeenAt,
      })
      .from(platformAdmins)
      .orderBy(asc(platformAdmins.fullName));
  }

  /** Adds another Super Admin. They sign in through the admin identity project with MFA. */
  async createAdmin(input: CreateAdminInput) {
    const { tx } = adminCtx();
    let row;
    try {
      [row] = await tx
        .insert(platformAdmins)
        .values({
          authProvider: 'firebase-admin',
          authProviderId: input.authProviderId,
          email: input.email,
          fullName: input.fullName,
        })
        .returning({
          id: platformAdmins.id,
          email: platformAdmins.email,
          fullName: platformAdmins.fullName,
        });
    } catch (err) {
      if (
        isUniqueViolation(err, 'platform_admins_email_unique') ||
        isUniqueViolation(err, 'platform_admins_provider_key')
      ) {
        throw new ConflictException({ code: 'DUPLICATE', message: 'This admin already exists' });
      }
      throw err;
    }
    await adminAudit({
      action: 'admin.admin_created',
      entityType: 'platform_admin',
      entityId: row!.id,
      entityRef: row!.email,
    });
    return row!;
  }

  private async activePlan(id: string, opts: { allowTrial?: boolean } = {}) {
    const [plan] = await adminCtx()
      .tx.select()
      .from(subscriptionPlans)
      .where(eq(subscriptionPlans.id, id))
      .limit(1);
    if (!plan || plan.status !== 'active' || (opts.allowTrial === false && plan.code === 'trial')) {
      throw new BadRequestException({
        code: 'VALIDATION_ERROR',
        message: 'Choose an active paid plan',
        details: [{ field: 'planId', message: 'Choose an active paid plan' }],
      });
    }
    return plan;
  }
}
