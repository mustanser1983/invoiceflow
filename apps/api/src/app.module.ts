import { Module } from '@nestjs/common';
import { APP_GUARD, APP_INTERCEPTOR } from '@nestjs/core';
import { RateLimitGuard } from './common/rate-limit.guard.js';
import { AuthGuard } from './common/context/auth.guard.js';
import { RequestContextInterceptor } from './common/context/request-context.interceptor.js';
import { IdempotencyInterceptor } from './common/idempotency.interceptor.js';
import { AuthProviderModule } from './infrastructure/auth/auth-provider.module.js';
import { DbModule } from './infrastructure/db/db.module.js';
import { AuditModule } from './modules/audit/audit.module.js';
import { AuthModule } from './modules/auth/auth.module.js';
import { HealthModule } from './modules/health/health.module.js';
import { TaxModule } from './modules/tax/tax.module.js';
import { TenantsModule } from './modules/tenants/tenants.module.js';
import { UsersModule } from './modules/users/users.module.js';
import { PartiesModule } from './modules/parties/parties.module.js';
import { ItemsModule } from './modules/items/items.module.js';
import { SalesModule } from './modules/sales/sales.module.js';
import { ReceiptsModule } from './modules/receipts/receipts.module.js';
import { PurchasesModule } from './modules/purchases/purchases.module.js';
import { ReportsModule } from './modules/reports/reports.module.js';
import { SubscriptionsModule } from './modules/subscriptions/subscriptions.module.js';
import { AdminModule } from './modules/admin/admin.module.js';

@Module({
  imports: [
    DbModule,
    AuthProviderModule,
    AuditModule,
    HealthModule,
    AuthModule,
    TenantsModule,
    TaxModule,
    UsersModule,
    PartiesModule,
    ItemsModule,
    SalesModule,
    ReceiptsModule,
    PurchasesModule,
    ReportsModule,
    SubscriptionsModule,
    AdminModule,
  ],
  providers: [
    { provide: APP_GUARD, useClass: RateLimitGuard },
    { provide: APP_GUARD, useClass: AuthGuard },
    { provide: APP_INTERCEPTOR, useClass: RequestContextInterceptor },
    // Must come after RequestContextInterceptor: it runs inside the request transaction.
    { provide: APP_INTERCEPTOR, useClass: IdempotencyInterceptor },
  ],
})
export class AppModule {}
