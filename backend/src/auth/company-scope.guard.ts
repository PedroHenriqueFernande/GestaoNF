import { ForbiddenException, Inject, Injectable, Logger, type CanActivate, type ExecutionContext } from '@nestjs/common';
import { z } from 'zod';
import { parseInput } from '../common/validate.js';
import { DatabaseService } from '../database/database.module.js';
import { assertPolicy, BillingRequiredException, denialOf, PermissionDeniedException } from '../permissions/actor.js';
import { downloadOf, policyOf } from '../permissions/permission.decorators.js';
import { assertMembershipMode, hasOperationalCompany, resolveMemberships } from '../permissions/permission-resolver.js';
import { routeEntry, type RequestContext } from './access.guard.js';

export const MAX_SCOPE_COMPANIES = 50;
const companyIdsSchema = z.string().transform(value => value.toLowerCase().split(','))
  .pipe(z.array(z.uuid()).min(1).max(MAX_SCOPE_COMPANIES, `Selecione até ${MAX_SCOPE_COMPANIES} empresas`))
  .refine(ids => new Set(ids).size === ids.length, 'Empresas repetidas');
/** Escopo de leitura consolidada: exatamente um entre `companies=all` e `companyIds=a,b`. */
export const companyScopeSchema = z.union([z.strictObject({ companies: z.literal('all') }), z.strictObject({ companyIds: companyIdsSchema })]);
/** Campos de escopo aceitos pelos schemas estritos. A autorização ocorre no guard. */
export const scopeQueryFields = { companies: z.string().optional(), companyIds: z.string().optional() };
const scopeArea = (entry: string): string =>
  /\/(crm|sales|finance|reports|customers|services)\/overview(?:\/|$)/.exec(entry)?.[1] ?? 'company';

/**
 * Resolve e autoriza no servidor, a cada requisição, as empresas de uma leitura consolidada.
 * A permissão declarada na rota é avaliada empresa a empresa (Spec 7.1):
 * - em `all`, ficam só as permitidas;
 * - em `companyIds`, qualquer empresa sem vínculo ou sem permissão gera 403.
 * Somente para rotas GET; escritas continuam com CompanyGuard.
 */
@Injectable()
export class CompanyScopeGuard implements CanActivate {
  private readonly logger = new Logger(CompanyScopeGuard.name);
  constructor(@Inject(DatabaseService) private readonly database: DatabaseService) {}
  async canActivate(context: ExecutionContext) {
    const request = context.switchToHttp().getRequest<RequestContext>();
    const query = (request.query ?? {}) as Record<string, unknown>;
    const scope = parseInput(companyScopeSchema, Object.fromEntries(['companies', 'companyIds'].filter(key => key in query).map(key => [key, query[key]])));
    const requested = 'companyIds' in scope ? scope.companyIds : null;
    const entry = routeEntry(request);
    const area = scopeArea(entry);
    const policy = policyOf(context.getHandler());
    if (!policy || policy.kind === 'owner') {
      this.logger.error({ event: 'permission_policy_missing', entry });
      throw new ForbiddenException('Rota sem política de permissão');
    }
    const memberships = await resolveMemberships(this.database.db, request.userId!, requested ?? 'all');
    if (!memberships.length && !(await hasOperationalCompany(this.database.db, request.userId!))) throw new BillingRequiredException();
    const logDenied = (authorized: number) => this.logger.warn({ event: `${area}_overview_scope_denied`, userId: request.userId,
      mode: requested ? 'ids' : 'all', requested: requested?.length ?? null, authorized });
    if (requested ? memberships.length !== requested.length : memberships.length === 0) {
      logDenied(memberships.length);
      if (area === 'crm' && !requested && 'keys' in policy) throw new PermissionDeniedException(policy.keys[0]);
      throw new ForbiddenException('Sem acesso a uma ou mais empresas selecionadas');
    }
    // Spec Planos 11.3: em download, `all` exclui as só leitura; companyIds com uma delas é negado.
    let usable = memberships;
    if (downloadOf(context.getHandler())) {
      const readOnly = memberships.find(m => m.actor.access === 'READ_ONLY');
      if (readOnly && (requested || memberships.every(m => m.actor.access === 'READ_ONLY'))) assertMembershipMode(readOnly, 'download', entry);
      usable = memberships.filter(m => m.actor.access === 'OPERATIONAL');
    }
    const allowed = usable.filter(m => denialOf(m.actor, policy) === null);
    const denied = usable.find(m => denialOf(m.actor, policy) !== null);
    if (denied && (requested || allowed.length === 0)) {
      if (area === 'crm') logDenied(allowed.length);
      assertPolicy(denied.actor, policy, entry);
    }
    request.companyActors = allowed.map(m => m.actor).sort((a, b) => a.companyId.localeCompare(b.companyId));
    request.companyIds = request.companyActors.map(actor => actor.companyId);
    return true;
  }
}
