import { HttpException, HttpStatus, InternalServerErrorException } from '@nestjs/common';
import { and, eq, ne } from 'drizzle-orm';
import {
  planFeatures,
  subscriptionPlans,
  subscriptions,
  tenants,
  type PlanFeature,
  type SubscriptionStatus,
} from '../../infrastructure/db/schema/index.js';
import type { Tx } from '../../infrastructure/db/transaction-manager.js';
import { addDays } from '../sales/dates.js';
import { canWrite, effectiveStatus, graceEnds } from './lifecycle.js';

export interface LiveSubscription {
  id: string;
  plan: { id: string; code: string; name: string; monthlyPrice: string; annualPrice: string };
  billingCycle: 'monthly' | 'annual';
  status: SubscriptionStatus;
  storedStatus: SubscriptionStatus;
  startDate: string;
  trialEndDate: string | null;
  currentPeriodStart: string;
  currentPeriodEnd: string;
  graceEndsOn: string;
  limits: Partial<Record<PlanFeature, { limit: number | null; enabled: boolean }>>;
}

/** Starts the free trial for a new business (SUB-001, SUB-003). */
export async function createTrial(tx: Tx, tenantId: string, today: string): Promise<void> {
  const [trial] = await tx
    .select({ id: subscriptionPlans.id, days: subscriptionPlans.trialDays })
    .from(subscriptionPlans)
    .where(eq(subscriptionPlans.code, 'trial'))
    .limit(1);
  if (!trial) throw new InternalServerErrorException('Trial plan is not seeded');
  const end = addDays(today, trial.days);
  await tx.insert(subscriptions).values({
    tenantId,
    planId: trial.id,
    status: 'trialing',
    startDate: today,
    trialEndDate: end,
    currentPeriodStart: today,
    currentPeriodEnd: end,
  });
}

/** The business's current subscription with its plan limits and today's effective status. */
export async function loadSubscription(
  tx: Tx,
  tenantId: string,
  today: string,
): Promise<LiveSubscription> {
  const [row] = await tx
    .select({ sub: subscriptions, plan: subscriptionPlans })
    .from(subscriptions)
    .innerJoin(subscriptionPlans, eq(subscriptionPlans.id, subscriptions.planId))
    .where(and(eq(subscriptions.tenantId, tenantId), ne(subscriptions.status, 'cancelled')))
    .limit(1);
  if (!row) throw new InternalServerErrorException('This business has no subscription');
  const features = await tx
    .select({
      code: planFeatures.featureCode,
      limit: planFeatures.featureLimit,
      enabled: planFeatures.enabled,
    })
    .from(planFeatures)
    .where(eq(planFeatures.planId, row.plan.id));
  const { sub, plan } = row;
  return {
    id: sub.id,
    plan: {
      id: plan.id,
      code: plan.code,
      name: plan.planName,
      monthlyPrice: plan.monthlyPrice,
      annualPrice: plan.annualPrice,
    },
    billingCycle: sub.billingCycle,
    status: effectiveStatus(sub, today),
    storedStatus: sub.status,
    startDate: sub.startDate,
    trialEndDate: sub.trialEndDate,
    currentPeriodStart: sub.currentPeriodStart,
    currentPeriodEnd: sub.currentPeriodEnd,
    graceEndsOn: graceEnds(sub),
    limits: Object.fromEntries(
      features.map((f) => [f.code, { limit: f.limit, enabled: f.enabled }]),
    ),
  };
}

/**
 * SUB-005: blocks changes for a suspended business (by its subscription, or by a Super Admin
 * suspending the business itself). Reading and exporting stay available.
 */
export async function assertCanWrite(tx: Tx, tenantId: string, today: string): Promise<void> {
  const [tenant] = await tx
    .select({ status: tenants.status })
    .from(tenants)
    .where(eq(tenants.id, tenantId))
    .limit(1);
  const sub = await loadSubscription(tx, tenantId, today);
  if (tenant?.status === 'suspended' || !canWrite(sub.status)) {
    throw new HttpException(
      {
        code: 'SUBSCRIPTION_INACTIVE',
        message:
          tenant?.status === 'suspended'
            ? 'This business is suspended. You can still view and export your records.'
            : 'Your subscription has lapsed. Renew it to make changes; you can still view and export your records.',
      },
      HttpStatus.PAYMENT_REQUIRED,
    );
  }
}

/** SUB-002 / S9-7: throws 402 when `used` has reached the plan's limit for `feature`. */
export async function assertWithinLimit(
  tx: Tx,
  tenantId: string,
  today: string,
  feature: PlanFeature,
  used: number,
  label: string,
): Promise<void> {
  const sub = await loadSubscription(tx, tenantId, today);
  const limit = sub.limits[feature]?.limit;
  if (limit !== null && limit !== undefined && used >= limit) {
    throw new HttpException(
      {
        code: 'PLAN_LIMIT_REACHED',
        message: `Your ${sub.plan.name} plan allows ${limit} ${label}. Upgrade to add more.`,
      },
      HttpStatus.PAYMENT_REQUIRED,
    );
  }
}
