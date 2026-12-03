import { BadRequestException, Injectable } from '@nestjs/common';
import { and, asc, count, eq, gte, inArray, isNull, lte, sql } from 'drizzle-orm';
import { z } from 'zod';
import {
  invoices,
  planFeatures,
  subscriptionPayments,
  subscriptionPlans,
  subscriptionRequests,
  tenantMemberships,
  userInvitations,
} from '../../infrastructure/db/schema/index.js';
import type { Tx } from '../../infrastructure/db/transaction-manager.js';
import { ctx, currentTenant, currentUser } from '../../common/context/request-context.js';
import { AuditService } from '../audit/audit.service.js';
import { loadTenantSalesContext } from '../sales/document-builder.js';
import { todayIn } from '../sales/dates.js';
import { monthRange } from '../reports/periods.js';
import { loadSubscription } from './subscriptions.js';

export const changeRequestSchema = z
  .object({
    planId: z.string().uuid('Choose a plan'),
    billingCycle: z.enum(['monthly', 'annual']),
    note: z.string().trim().max(1000).nullable().optional(),
  })
  .strict();
export type ChangeRequestInput = z.infer<typeof changeRequestSchema>;

/** Usage counted against plan limits (SUB-008). */
export async function usage(tx: Tx, tenantId: string, today: string, timezone: string) {
  const [{ users } = { users: 0 }] = await tx
    .select({ users: count() })
    .from(tenantMemberships)
    .where(and(eq(tenantMemberships.tenantId, tenantId), eq(tenantMemberships.status, 'active')));
  const [{ invites } = { invites: 0 }] = await tx
    .select({ invites: count() })
    .from(userInvitations)
    .where(
      and(
        eq(userInvitations.tenantId, tenantId),
        isNull(userInvitations.acceptedAt),
        sql`${userInvitations.expiresAt} > now()`,
      ),
    );
  const month = monthRange(today);
  const [{ issued } = { issued: 0 }] = await tx
    .select({ issued: count() })
    .from(invoices)
    .where(
      and(
        eq(invoices.tenantId, tenantId),
        eq(invoices.invoiceType, 'standard'),
        inArray(invoices.status, ['issued', 'partially_paid', 'paid', 'cancelled']),
        gte(sql`(${invoices.issuedAt} AT TIME ZONE ${timezone})::date`, month.from),
        lte(sql`(${invoices.issuedAt} AT TIME ZONE ${timezone})::date`, month.to),
      ),
    );
  return { users, pendingInvitations: invites, invoicesThisMonth: issued };
}

/** The business's own view of its subscription (SUB-008). */
@Injectable()
export class SubscriptionsService {
  constructor(private readonly audit: AuditService) {}

  async current() {
    const { tx } = ctx();
    const tenantId = currentTenant().id;
    const { timezone } = await loadTenantSalesContext(tx, tenantId);
    const today = todayIn(timezone);
    const sub = await loadSubscription(tx, tenantId, today);
    const payments = await tx
      .select({
        paymentDate: subscriptionPayments.paymentDate,
        amount: subscriptionPayments.amount,
        currencyCode: subscriptionPayments.currencyCode,
        periodStart: subscriptionPayments.periodStart,
        periodEnd: subscriptionPayments.periodEnd,
        paymentReference: subscriptionPayments.paymentReference,
      })
      .from(subscriptionPayments)
      .where(eq(subscriptionPayments.tenantId, tenantId))
      .orderBy(sql`${subscriptionPayments.paymentDate} DESC`)
      .limit(12);
    const openRequests = await tx
      .select({
        id: subscriptionRequests.id,
        planId: subscriptionRequests.planId,
        billingCycle: subscriptionRequests.billingCycle,
        createdAt: subscriptionRequests.createdAt,
      })
      .from(subscriptionRequests)
      .where(
        and(eq(subscriptionRequests.tenantId, tenantId), eq(subscriptionRequests.status, 'open')),
      );
    return { ...sub, usage: await usage(tx, tenantId, today, timezone), payments, openRequests };
  }

  /** Plans a business can move to (retired plans and the trial are not offered). */
  async plans() {
    const { tx } = ctx();
    const plans = await tx
      .select()
      .from(subscriptionPlans)
      .where(and(eq(subscriptionPlans.status, 'active'), sql`${subscriptionPlans.code} <> 'trial'`))
      .orderBy(asc(subscriptionPlans.sortOrder));
    const features = await tx.select().from(planFeatures);
    return plans.map((p) => ({
      id: p.id,
      code: p.code,
      name: p.planName,
      description: p.description,
      monthlyPrice: p.monthlyPrice,
      annualPrice: p.annualPrice,
      currencyCode: p.currencyCode,
      features: features
        .filter((f) => f.planId === p.id)
        .map((f) => ({ code: f.featureCode, limit: f.featureLimit, enabled: f.enabled })),
    }));
  }

  /** Asks the Invoiceflow team to change plan; allowed even when suspended. */
  async requestChange(input: ChangeRequestInput) {
    const { tx } = ctx();
    const [plan] = await tx
      .select({
        id: subscriptionPlans.id,
        name: subscriptionPlans.planName,
        status: subscriptionPlans.status,
        code: subscriptionPlans.code,
      })
      .from(subscriptionPlans)
      .where(eq(subscriptionPlans.id, input.planId))
      .limit(1);
    if (!plan || plan.status !== 'active' || plan.code === 'trial') {
      throw new BadRequestException({
        code: 'VALIDATION_ERROR',
        message: 'Choose one of the available plans',
        details: [{ field: 'planId', message: 'Choose one of the available plans' }],
      });
    }
    const [row] = await tx
      .insert(subscriptionRequests)
      .values({
        tenantId: currentTenant().id,
        requestedBy: currentUser().id,
        planId: plan.id,
        billingCycle: input.billingCycle,
        note: input.note ?? null,
      })
      .returning();
    await this.audit.record({
      action: 'subscription.change_requested',
      entityType: 'subscription_request',
      entityId: row!.id,
      entityRef: plan.name,
      after: { plan: plan.name, billingCycle: input.billingCycle },
    });
    return row!;
  }
}
