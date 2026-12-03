import {
  Body,
  Controller,
  Get,
  HttpCode,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  Query,
  UseInterceptors,
} from '@nestjs/common';
import { Public } from '../../common/context/decorators.js';
import { ZodValidationPipe } from '../../common/zod-validation.pipe.js';
import { AdminContextInterceptor } from './admin-context.js';
import {
  createAdminSchema,
  createPlanSchema,
  listAuditSchema,
  listRequestsSchema,
  listSubscriptionsSchema,
  listTenantsSchema,
  recordPaymentSchema,
  tenantStatusSchema,
  updatePlanSchema,
  updateRequestSchema,
  updateSubscriptionSchema,
  viewTenantSchema,
  type CreateAdminInput,
  type CreatePlanInput,
  type ListAuditQuery,
  type ListRequestsQuery,
  type ListSubscriptionsQuery,
  type ListTenantsQuery,
  type RecordPaymentInput,
  type TenantStatusInput,
  type UpdatePlanInput,
  type UpdateRequestInput,
  type UpdateSubscriptionInput,
  type ViewTenantQuery,
} from './admin.dto.js';
import { AdminService } from './admin.service.js';

const uuid = new ParseUUIDPipe();

/**
 * Super Admin API (PRD §2.1). @Public() takes it out of the tenant pipeline; the
 * AdminContextInterceptor applies its own sign-in (admin identity project, MFA required) and
 * runs every request as the invoiceflow_admin database role.
 */
@Controller('admin')
@Public()
@UseInterceptors(AdminContextInterceptor)
export class AdminController {
  constructor(private readonly admin: AdminService) {}

  @Get('me')
  me() {
    return this.admin.me();
  }

  @Get('dashboard')
  dashboard() {
    return this.admin.dashboard();
  }

  @Get('tenants')
  listTenants(@Query(new ZodValidationPipe(listTenantsSchema)) q: ListTenantsQuery) {
    return this.admin.listTenants(q);
  }

  /** Needs ?reason=… — every view is audited (AUD-004). */
  @Get('tenants/:id')
  getTenant(
    @Param('id', uuid) id: string,
    @Query(new ZodValidationPipe(viewTenantSchema)) q: ViewTenantQuery,
  ) {
    return this.admin.getTenant(id, q);
  }

  @Patch('tenants/:id/status')
  setTenantStatus(
    @Param('id', uuid) id: string,
    @Body(new ZodValidationPipe(tenantStatusSchema)) body: TenantStatusInput,
  ) {
    return this.admin.setTenantStatus(id, body);
  }

  @Get('subscriptions')
  listSubscriptions(
    @Query(new ZodValidationPipe(listSubscriptionsSchema)) q: ListSubscriptionsQuery,
  ) {
    return this.admin.listSubscriptions(q);
  }

  @Patch('subscriptions/:id')
  updateSubscription(
    @Param('id', uuid) id: string,
    @Body(new ZodValidationPipe(updateSubscriptionSchema)) body: UpdateSubscriptionInput,
  ) {
    return this.admin.updateSubscription(id, body);
  }

  @Post('subscriptions/:id/payments')
  recordPayment(
    @Param('id', uuid) id: string,
    @Body(new ZodValidationPipe(recordPaymentSchema)) body: RecordPaymentInput,
  ) {
    return this.admin.recordPayment(id, body);
  }

  @Get('plans')
  listPlans() {
    return this.admin.listPlans();
  }

  @Post('plans')
  createPlan(@Body(new ZodValidationPipe(createPlanSchema)) body: CreatePlanInput) {
    return this.admin.createPlan(body);
  }

  @Patch('plans/:id')
  updatePlan(
    @Param('id', uuid) id: string,
    @Body(new ZodValidationPipe(updatePlanSchema)) body: UpdatePlanInput,
  ) {
    return this.admin.updatePlan(id, body);
  }

  @Get('subscription-requests')
  listRequests(@Query(new ZodValidationPipe(listRequestsSchema)) q: ListRequestsQuery) {
    return this.admin.listRequests(q);
  }

  @Patch('subscription-requests/:id')
  updateRequest(
    @Param('id', uuid) id: string,
    @Body(new ZodValidationPipe(updateRequestSchema)) body: UpdateRequestInput,
  ) {
    return this.admin.updateRequest(id, body);
  }

  @Get('audit-logs')
  auditLogs(@Query(new ZodValidationPipe(listAuditSchema)) q: ListAuditQuery) {
    return this.admin.auditLogs(q);
  }

  /** Run nightly by a scheduler (to be configured with deployment); safe to repeat. */
  @Post('jobs/subscription-lifecycle')
  @HttpCode(200)
  runLifecycle() {
    return this.admin.runLifecycle();
  }

  @Get('admins')
  listAdmins() {
    return this.admin.listAdmins();
  }

  @Post('admins')
  createAdmin(@Body(new ZodValidationPipe(createAdminSchema)) body: CreateAdminInput) {
    return this.admin.createAdmin(body);
  }
}
