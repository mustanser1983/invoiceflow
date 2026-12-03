import type { SubscriptionStatus } from '../../infrastructure/db/schema/index.js';
import { addDays } from '../sales/dates.js';

/**
 * Subscription lifecycle (SUB-003, SUB-004), as pure date logic:
 *
 *   trialing ──trial ends──▶ past_due (grace period) ──grace ends──▶ suspended
 *   active ──period ends──▶ past_due (grace period) ──grace ends──▶ suspended
 *   a confirmed payment ──▶ active with a new period
 *
 * The stored status can lag behind (the nightly job persists it), so access checks always use
 * `effectiveStatus`, which works from today's date.
 */
export interface LifecycleFields {
  status: SubscriptionStatus;
  currentPeriodEnd: string;
  trialEndDate: string | null;
  graceDays: number;
}

/** The last day the subscription is fully paid up (trial end or period end). */
export function coveredUntil(sub: LifecycleFields): string {
  return sub.status === 'trialing' && sub.trialEndDate ? sub.trialEndDate : sub.currentPeriodEnd;
}

/** Last day of the grace period: still usable, but past due. */
export function graceEnds(sub: LifecycleFields): string {
  return addDays(coveredUntil(sub), sub.graceDays);
}

export function effectiveStatus(sub: LifecycleFields, today: string): SubscriptionStatus {
  if (sub.status === 'cancelled' || sub.status === 'suspended') return sub.status;
  if (today <= coveredUntil(sub)) return sub.status === 'past_due' ? 'past_due' : sub.status;
  return today <= graceEnds(sub) ? 'past_due' : 'suspended';
}

/** SUB-005: suspended and cancelled businesses can read and export but not change anything. */
export function canWrite(status: SubscriptionStatus): boolean {
  return status !== 'suspended' && status !== 'cancelled';
}

/** A paid period: monthly runs to the day before the same date next month; annual likewise. */
export function periodEnd(start: string, cycle: 'monthly' | 'annual'): string {
  const [y, m, d] = start.split('-').map(Number) as [number, number, number];
  const months = cycle === 'monthly' ? 1 : 12;
  // Same day next period, clamped to the month's length, minus one day.
  const target = new Date(Date.UTC(y, m - 1 + months, 1));
  const lastDay = new Date(
    Date.UTC(target.getUTCFullYear(), target.getUTCMonth() + 1, 0),
  ).getUTCDate();
  target.setUTCDate(Math.min(d, lastDay));
  return addDays(target.toISOString().slice(0, 10), -1);
}

/**
 * Where a newly paid period starts: straight after the current paid-up date if the business
 * pays early, otherwise today (a lapsed business doesn't pay for time it couldn't use).
 */
export function nextPeriodStart(sub: LifecycleFields, today: string): string {
  if (sub.status === 'trialing') return today;
  const resume = addDays(sub.currentPeriodEnd, 1);
  return resume > today ? resume : today;
}
