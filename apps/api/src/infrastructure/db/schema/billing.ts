import { sql } from 'drizzle-orm';
import {
  boolean,
  check,
  date,
  index,
  integer,
  numeric,
  pgTable,
  smallint,
  text,
  timestamp,
  unique,
  uuid,
} from 'drizzle-orm/pg-core';
import { tenants, users } from './access.js';
import { citext } from './types.js';

// Subscriptions and the Super Admin (DATABASE_ERD.md §4.9, PRD §3.15). RLS, the admin database
// role and plan seeds are in drizzle/0017_billing_rls_admin_seed.sql.

const money = (name: string) => numeric(name, { precision: 19, scale: 4 });

/** Platform staff. A separate identity realm from tenant users (ADR-0002). */
export const platformAdmins = pgTable(
  'platform_admins',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    authProvider: text('auth_provider').notNull(),
    authProviderId: text('auth_provider_id').notNull(),
    email: citext('email').notNull().unique(),
    fullName: text('full_name').notNull(),
    status: text('status').$type<'active' | 'disabled'>().notNull().default('active'),
    lastSeenAt: timestamp('last_seen_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    unique('platform_admins_provider_key').on(t.authProvider, t.authProviderId),
    check('platform_admins_status_chk', sql`${t.status} IN ('active','disabled')`),
  ],
);

export const subscriptionPlans = pgTable(
  'subscription_plans',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    code: text('code').notNull().unique(),
    planName: text('plan_name').notNull(),
    description: text('description'),
    monthlyPrice: money('monthly_price').notNull(),
    annualPrice: money('annual_price').notNull(),
    currencyCode: text('currency_code').notNull().default('AED'),
    trialDays: smallint('trial_days').notNull().default(0),
    /** Offered to tenants (retired plans stay on existing subscriptions). */
    status: text('status').$type<'active' | 'retired'>().notNull().default('active'),
    sortOrder: smallint('sort_order').notNull().default(0),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    check('subscription_plans_status_chk', sql`${t.status} IN ('active','retired')`),
    check('subscription_plans_prices_chk', sql`${t.monthlyPrice} >= 0 AND ${t.annualPrice} >= 0`),
  ],
);

export const PLAN_FEATURES = ['max_users', 'max_invoices_month', 'custom_reports'] as const;
export type PlanFeature = (typeof PLAN_FEATURES)[number];

export const planFeatures = pgTable(
  'plan_features',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    planId: uuid('plan_id')
      .notNull()
      .references(() => subscriptionPlans.id, { onDelete: 'cascade' }),
    featureCode: text('feature_code').$type<PlanFeature>().notNull(),
    /** NULL = unlimited. */
    featureLimit: integer('feature_limit'),
    enabled: boolean('enabled').notNull().default(true),
  },
  (t) => [
    unique('plan_features_plan_feature_key').on(t.planId, t.featureCode),
    check('plan_features_limit_chk', sql`${t.featureLimit} IS NULL OR ${t.featureLimit} >= 0`),
  ],
);

export const SUBSCRIPTION_STATUSES = [
  'trialing',
  'active',
  'past_due',
  'suspended',
  'cancelled',
] as const;
export type SubscriptionStatus = (typeof SUBSCRIPTION_STATUSES)[number];

export const subscriptions = pgTable(
  'subscriptions',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    tenantId: uuid('tenant_id')
      .notNull()
      .references(() => tenants.id),
    planId: uuid('plan_id')
      .notNull()
      .references(() => subscriptionPlans.id),
    billingCycle: text('billing_cycle').$type<'monthly' | 'annual'>().notNull().default('monthly'),
    /** Stored status; the effective status also depends on today's date (see lifecycle.ts). */
    status: text('status').$type<SubscriptionStatus>().notNull(),
    startDate: date('start_date').notNull(),
    trialEndDate: date('trial_end_date'),
    currentPeriodStart: date('current_period_start').notNull(),
    currentPeriodEnd: date('current_period_end').notNull(),
    graceDays: smallint('grace_days').notNull().default(7),
    cancelledAt: timestamp('cancelled_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index('subscriptions_tenant_idx').on(t.tenantId),
    check(
      'subscriptions_status_chk',
      sql`${t.status} IN ('trialing','active','past_due','suspended','cancelled')`,
    ),
    check('subscriptions_cycle_chk', sql`${t.billingCycle} IN ('monthly','annual')`),
    check('subscriptions_period_chk', sql`${t.currentPeriodEnd} >= ${t.currentPeriodStart}`),
    check('subscriptions_grace_chk', sql`${t.graceDays} BETWEEN 0 AND 90`),
  ],
);

/** Payments recorded by a Super Admin (SUB-007: manual confirmation for MVP). */
export const subscriptionPayments = pgTable(
  'subscription_payments',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    tenantId: uuid('tenant_id')
      .notNull()
      .references(() => tenants.id),
    subscriptionId: uuid('subscription_id')
      .notNull()
      .references(() => subscriptions.id),
    planId: uuid('plan_id')
      .notNull()
      .references(() => subscriptionPlans.id),
    billingCycle: text('billing_cycle').$type<'monthly' | 'annual'>().notNull(),
    amount: money('amount').notNull(),
    currencyCode: text('currency_code').notNull().default('AED'),
    paymentReference: text('payment_reference').notNull(),
    paymentDate: date('payment_date').notNull(),
    periodStart: date('period_start').notNull(),
    periodEnd: date('period_end').notNull(),
    paymentStatus: text('payment_status')
      .$type<'confirmed' | 'refunded'>()
      .notNull()
      .default('confirmed'),
    recordedBy: uuid('recorded_by')
      .notNull()
      .references(() => platformAdmins.id),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index('subscription_payments_tenant_idx').on(t.tenantId, t.paymentDate),
    check('subscription_payments_amount_chk', sql`${t.amount} > 0`),
    check('subscription_payments_status_chk', sql`${t.paymentStatus} IN ('confirmed','refunded')`),
  ],
);

/** A tenant asking to change plan (manual handling until online payments, SUB-007). */
export const subscriptionRequests = pgTable(
  'subscription_requests',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    tenantId: uuid('tenant_id')
      .notNull()
      .references(() => tenants.id),
    requestedBy: uuid('requested_by')
      .notNull()
      .references(() => users.id),
    planId: uuid('plan_id')
      .notNull()
      .references(() => subscriptionPlans.id),
    billingCycle: text('billing_cycle').$type<'monthly' | 'annual'>().notNull(),
    note: text('note'),
    status: text('status').$type<'open' | 'done' | 'declined'>().notNull().default('open'),
    handledBy: uuid('handled_by').references(() => platformAdmins.id),
    handledAt: timestamp('handled_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index('subscription_requests_status_idx').on(t.status, t.createdAt),
    check('subscription_requests_status_chk', sql`${t.status} IN ('open','done','declined')`),
    check('subscription_requests_cycle_chk', sql`${t.billingCycle} IN ('monthly','annual')`),
  ],
);
