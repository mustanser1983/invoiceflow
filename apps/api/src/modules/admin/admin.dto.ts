import { z } from 'zod';
import { PLAN_FEATURES, SUBSCRIPTION_STATUSES } from '../../infrastructure/db/schema/index.js';
import { isoDate } from '../sales/document-builder.js';

const reason = z.string().trim().min(5, 'Give a reason (at least 5 characters)').max(500);
const price = z
  .string()
  .trim()
  .regex(/^\d{1,13}(\.\d{1,2})?$/, 'Enter a price such as 99 or 99.50');

export const listTenantsSchema = z
  .object({
    page: z.coerce.number().int().min(1).default(1),
    pageSize: z.coerce.number().int().min(1).max(100).default(25),
    search: z.string().trim().max(100).optional(),
    status: z.enum(['active', 'suspended', 'closed']).optional(),
  })
  .strict();

/** AUD-004: every look at one business's details needs a reason, which is audited. */
export const viewTenantSchema = z.object({ reason }).strict();

export const tenantStatusSchema = z
  .object({ status: z.enum(['active', 'suspended']), reason })
  .strict();

export const listSubscriptionsSchema = z
  .object({
    page: z.coerce.number().int().min(1).default(1),
    pageSize: z.coerce.number().int().min(1).max(100).default(25),
    status: z.enum(SUBSCRIPTION_STATUSES).optional(),
    planCode: z.string().trim().max(40).optional(),
  })
  .strict();

export const updateSubscriptionSchema = z
  .object({
    planId: z.string().uuid().optional(),
    billingCycle: z.enum(['monthly', 'annual']).optional(),
    /** Extend (or shorten) a trial. */
    trialEndDate: isoDate.optional(),
    graceDays: z.number().int().min(0).max(90).optional(),
    status: z.enum(['active', 'suspended', 'cancelled']).optional(),
    reason,
  })
  .strict()
  .refine((v) => Object.keys(v).length > 1, 'Nothing to update');

export const recordPaymentSchema = z
  .object({
    amount: price.refine((v) => Number(v) > 0, 'Must be greater than zero'),
    paymentReference: z.string().trim().min(2).max(100),
    paymentDate: isoDate.optional(),
    planId: z.string().uuid().optional(),
    billingCycle: z.enum(['monthly', 'annual']).optional(),
  })
  .strict();

const featureSchema = z
  .object({
    featureCode: z.enum(PLAN_FEATURES),
    featureLimit: z.number().int().min(0).nullable(),
    enabled: z.boolean().default(true),
  })
  .strict();

export const createPlanSchema = z
  .object({
    code: z
      .string()
      .trim()
      .regex(/^[a-z][a-z0-9_]{1,39}$/, 'Use lowercase letters, digits and _'),
    planName: z.string().trim().min(2).max(80),
    description: z.string().trim().max(300).nullable().optional(),
    monthlyPrice: price,
    annualPrice: price,
    trialDays: z.number().int().min(0).max(90).default(0),
    sortOrder: z.number().int().min(0).max(100).default(10),
    features: z.array(featureSchema).max(20).default([]),
  })
  .strict();

export const updatePlanSchema = z
  .object({
    planName: z.string().trim().min(2).max(80).optional(),
    description: z.string().trim().max(300).nullable().optional(),
    monthlyPrice: price.optional(),
    annualPrice: price.optional(),
    trialDays: z.number().int().min(0).max(90).optional(),
    sortOrder: z.number().int().min(0).max(100).optional(),
    status: z.enum(['active', 'retired']).optional(),
    features: z.array(featureSchema).max(20).optional(),
  })
  .strict()
  .refine((v) => Object.keys(v).length > 0, 'Nothing to update');

export const listRequestsSchema = z
  .object({ status: z.enum(['open', 'done', 'declined']).default('open') })
  .strict();

export const updateRequestSchema = z.object({ status: z.enum(['done', 'declined']) }).strict();

export const listAuditSchema = z
  .object({
    page: z.coerce.number().int().min(1).default(1),
    pageSize: z.coerce.number().int().min(1).max(200).default(50),
    tenantId: z.string().uuid().optional(),
    actorType: z.enum(['user', 'super_admin', 'system']).optional(),
    action: z.string().trim().max(80).optional(),
  })
  .strict();

export const createAdminSchema = z
  .object({
    authProviderId: z.string().trim().min(3).max(128),
    email: z.string().trim().toLowerCase().email(),
    fullName: z.string().trim().min(2).max(120),
  })
  .strict();

export type ListTenantsQuery = z.infer<typeof listTenantsSchema>;
export type ViewTenantQuery = z.infer<typeof viewTenantSchema>;
export type TenantStatusInput = z.infer<typeof tenantStatusSchema>;
export type ListSubscriptionsQuery = z.infer<typeof listSubscriptionsSchema>;
export type UpdateSubscriptionInput = z.infer<typeof updateSubscriptionSchema>;
export type RecordPaymentInput = z.infer<typeof recordPaymentSchema>;
export type CreatePlanInput = z.infer<typeof createPlanSchema>;
export type UpdatePlanInput = z.infer<typeof updatePlanSchema>;
export type ListRequestsQuery = z.infer<typeof listRequestsSchema>;
export type UpdateRequestInput = z.infer<typeof updateRequestSchema>;
export type ListAuditQuery = z.infer<typeof listAuditSchema>;
export type CreateAdminInput = z.infer<typeof createAdminSchema>;
