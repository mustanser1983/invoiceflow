import {
  BadRequestException,
  CallHandler,
  ConflictException,
  ExecutionContext,
  Injectable,
  NestInterceptor,
  SetMetadata,
} from '@nestjs/common';
import { HTTP_CODE_METADATA } from '@nestjs/common/constants.js';
import { Reflector } from '@nestjs/core';
import { and, eq, sql } from 'drizzle-orm';
import type { Request, Response } from 'express';
import { createHash } from 'node:crypto';
import { from, Observable } from 'rxjs';
import { idempotencyKeys } from '../infrastructure/db/schema/index.js';
import { ctx } from './context/request-context.js';

const IDEMPOTENT = 'invoiceflow:idempotent';

/**
 * Marks a posting endpoint (🔒 in ARCHITECTURE_AND_API.md §8). The caller must send an
 * `Idempotency-Key`; retrying with the same key returns the first response instead of posting
 * again (XC-7, integrity rule 10).
 */
export const Idempotent = () => SetMetadata(IDEMPOTENT, true);

const KEY = /^[A-Za-z0-9_-]{8,100}$/;

/**
 * Runs inside the request transaction (after RequestContextInterceptor), so the key row commits
 * or rolls back with the work it protects. A concurrent request with the same key waits on the
 * key's primary key until the first commits, then replays its response.
 */
@Injectable()
export class IdempotencyInterceptor implements NestInterceptor {
  constructor(private readonly reflector: Reflector) {}

  intercept(context: ExecutionContext, next: CallHandler): Observable<unknown> {
    if (!this.reflector.get<boolean>(IDEMPOTENT, context.getHandler())) return next.handle();

    const http = context.switchToHttp();
    const req = http.getRequest<Request>();
    const res = http.getResponse<Response>();
    const key = req.header('idempotency-key');
    if (!key || !KEY.test(key)) {
      throw new BadRequestException({
        code: 'IDEMPOTENCY_KEY_REQUIRED',
        message: 'Send an Idempotency-Key header (8–100 letters, digits, - or _)',
      });
    }

    return from(
      (async () => {
        const { tx, tenant } = ctx();
        if (!tenant) throw new Error('@Idempotent() routes must be tenant-scoped');
        const requestHash = createHash('sha256')
          .update(
            `${req.method} ${req.originalUrl.split('?')[0]}\n${JSON.stringify(req.body ?? {})}`,
          )
          .digest('hex');

        const inserted = await tx
          .insert(idempotencyKeys)
          .values({ tenantId: tenant.id, key, requestHash })
          .onConflictDoNothing()
          .returning({ key: idempotencyKeys.key });

        if (inserted.length === 0) {
          const [stored] = await tx
            .select()
            .from(idempotencyKeys)
            .where(and(eq(idempotencyKeys.tenantId, tenant.id), eq(idempotencyKeys.key, key)))
            .limit(1);
          if (!stored || stored.requestHash !== requestHash) {
            throw new ConflictException({
              code: 'IDEMPOTENCY_CONFLICT',
              message: 'This Idempotency-Key was already used for a different request',
            });
          }
          res.setHeader('Idempotent-Replayed', 'true');
          return stored.responseBody;
        }

        const result: unknown = await new Promise((resolve, reject) => {
          next
            .handle()
            .subscribe({ next: resolve, error: reject, complete: () => resolve(undefined) });
        });
        await tx
          .update(idempotencyKeys)
          .set({
            responseCode: this.statusFor(context, req),
            responseBody: sql`${JSON.stringify(result ?? null)}::jsonb`,
          })
          .where(and(eq(idempotencyKeys.tenantId, tenant.id), eq(idempotencyKeys.key, key)));
        return result;
      })(),
    );
  }

  /** Nest sets the status after interceptors run, so derive it the same way Nest does. */
  private statusFor(context: ExecutionContext, req: Request): number {
    const code = this.reflector.get<number | undefined>(HTTP_CODE_METADATA, context.getHandler());
    return code ?? (req.method === 'POST' ? 201 : 200);
  }
}
