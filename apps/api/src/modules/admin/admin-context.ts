import { AsyncLocalStorage } from 'node:async_hooks';
import {
  CallHandler,
  ExecutionContext,
  ForbiddenException,
  Inject,
  Injectable,
  InternalServerErrorException,
  NestInterceptor,
  ServiceUnavailableException,
  UnauthorizedException,
} from '@nestjs/common';
import { eq, sql } from 'drizzle-orm';
import type { Request, Response } from 'express';
import { from, lastValueFrom, Observable } from 'rxjs';
import {
  ADMIN_AUTH_PROVIDER,
  AuthProviderNotConfiguredError,
  type AuthProvider,
} from '../../infrastructure/auth/auth-provider.js';
import { auditLogs, platformAdmins } from '../../infrastructure/db/schema/index.js';
import { TransactionManager, type Tx } from '../../infrastructure/db/transaction-manager.js';
import { redact } from '../audit/audit.service.js';

export interface AdminContext {
  tx: Tx;
  admin: { id: string; email: string; fullName: string };
  requestId: string | undefined;
  ipAddress: string | undefined;
  userAgent: string | undefined;
}

const storage = new AsyncLocalStorage<AdminContext>();

export function adminCtx(): AdminContext {
  const current = storage.getStore();
  if (!current) throw new InternalServerErrorException('Admin context is not available');
  return current;
}

/**
 * The Super Admin pipeline (S9-1): verifies the token against the admin identity project,
 * requires a second factor, then runs the request in one transaction as invoiceflow_admin with a
 * known, active platform admin. Admin controllers are @Public() for the tenant pipeline and use
 * this interceptor instead.
 */
@Injectable()
export class AdminContextInterceptor implements NestInterceptor {
  constructor(
    @Inject(ADMIN_AUTH_PROVIDER) private readonly authProvider: AuthProvider,
    private readonly transactions: TransactionManager,
  ) {}

  intercept(context: ExecutionContext, next: CallHandler): Observable<unknown> {
    const req = context.switchToHttp().getRequest<Request>();
    const res = context.switchToHttp().getResponse<Response>();
    return from(
      (async () => {
        const match = /^Bearer\s+(\S+)$/i.exec(req.header('authorization') ?? '');
        if (!match?.[1]) {
          throw new UnauthorizedException({ code: 'UNAUTHENTICATED', message: 'Please sign in' });
        }
        let identity;
        try {
          identity = await this.authProvider.verifyToken(match[1]);
        } catch (err) {
          if (err instanceof AuthProviderNotConfiguredError) {
            throw new ServiceUnavailableException({
              code: 'AUTH_NOT_CONFIGURED',
              message: 'Admin sign-in is not available right now',
            });
          }
          throw new UnauthorizedException({
            code: 'UNAUTHENTICATED',
            message: 'Your session has expired. Please sign in again.',
          });
        }
        if (!identity.mfa) {
          throw new ForbiddenException({
            code: 'MFA_REQUIRED',
            message: 'Sign in with your second factor to use the admin portal',
          });
        }

        return this.transactions.run(
          {},
          async (tx) => {
            const [admin] = await tx
              .select()
              .from(platformAdmins)
              .where(
                sql`${platformAdmins.authProvider} = ${identity.provider} AND ${platformAdmins.authProviderId} = ${identity.providerUserId}`,
              )
              .limit(1);
            if (!admin || admin.status !== 'active') {
              throw new ForbiddenException({
                code: 'NOT_ADMIN',
                message: 'This account is not a platform administrator',
              });
            }
            await tx
              .update(platformAdmins)
              .set({ lastSeenAt: sql`now()` })
              .where(eq(platformAdmins.id, admin.id));
            const store: AdminContext = {
              tx,
              admin: { id: admin.id, email: admin.email, fullName: admin.fullName },
              requestId: res.locals?.requestId as string | undefined,
              ipAddress: req.ip,
              userAgent: req.header('user-agent'),
            };
            return storage.run(store, () =>
              lastValueFrom(next.handle(), { defaultValue: undefined }),
            );
          },
          'admin',
        );
      })(),
    );
  }
}

/** Audit rows for platform actions (AUD-004): actor is the Super Admin. */
export async function adminAudit(entry: {
  action: string;
  entityType: string;
  entityId?: string;
  entityRef?: string;
  tenantId?: string | null;
  reason?: string;
  before?: Record<string, unknown>;
  after?: Record<string, unknown>;
}): Promise<void> {
  const { tx, admin, requestId, ipAddress, userAgent } = adminCtx();
  await tx.insert(auditLogs).values({
    tenantId: entry.tenantId ?? null,
    actorType: 'super_admin',
    actorId: admin.id,
    action: entry.action,
    entityType: entry.entityType,
    entityId: entry.entityId ?? null,
    entityRef: entry.entityRef ?? null,
    beforeData: entry.before ? redact(entry.before) : null,
    afterData: entry.after ? redact(entry.after) : null,
    reason: entry.reason ?? null,
    requestId: requestId ?? null,
    ipAddress: ipAddress ?? null,
    userAgent: userAgent?.slice(0, 500) ?? null,
  });
}
