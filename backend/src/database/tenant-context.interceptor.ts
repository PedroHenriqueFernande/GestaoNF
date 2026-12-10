// backend/src/database/tenant-context.interceptor.ts
import { Global, Injectable, Module, type CallHandler, type ExecutionContext, type NestInterceptor } from '@nestjs/common';
import { APP_INTERCEPTOR } from '@nestjs/core';
import { Observable } from 'rxjs';
import type { RequestContext } from '../auth/access.guard.js';
import { runWithContext, type TenantContext } from './tenant-context.js';

/** As empresas vêm só dos campos que os guards preencheram a partir do resolveMemberships (I5). Sem usuário, sem contexto. */
export function contextFromRequest(request: Pick<RequestContext, 'userId' | 'companyId' | 'companyIds'>): TenantContext | null {
  if (!request.userId) return null;
  return { kind: 'user', userId: request.userId, companyIds: request.companyIds ?? (request.companyId ? [request.companyId] : []) };
}

/** Roda depois dos guards e envolve o handler, inclusive o trabalho assíncrono que ele dispara (Spec 00, R14). */
@Injectable()
export class TenantContextInterceptor implements NestInterceptor {
  intercept(context: ExecutionContext, next: CallHandler): Observable<unknown> {
    if (context.getType() !== 'http') return next.handle();
    const tenant = contextFromRequest(context.switchToHttp().getRequest<RequestContext>());
    if (!tenant) return next.handle();
    return new Observable((subscriber) => runWithContext(tenant, () => next.handle().subscribe(subscriber)));
  }
}

@Global()
@Module({ providers: [{ provide: APP_INTERCEPTOR, useClass: TenantContextInterceptor }] })
export class TenantContextModule {}
