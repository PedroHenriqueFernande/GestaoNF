import { BadRequestException, ConflictException, Inject, Injectable, UnprocessableEntityException } from '@nestjs/common';
import { createHash } from 'node:crypto';
import { sql, type SQL } from 'drizzle-orm';
import { DatabaseService } from '../database/database.module.js';
import { CrmPolicyService } from '../crm/crm-policy.service.js';
import type { CrmDb } from '../crm/crm-normalization.js';
import { can, PermissionDeniedException, requirePermission, type Actor } from '../permissions/actor.js';
import { REPORT_OPTION_PERMISSION, reportViewActors, requireReportExport, requireReportView } from './report-access.js';
import { reportCursorSchema, type CatalogReport, type ReportInput, type ReportType } from './reports.schemas.js';

export type ReportRow = Record<string, unknown> & { id: string; _sort: string };
type Definition = { rows: SQL; summary: SQL; target?: string; calendarSort?: boolean };
type OptionField = 'customerId' | 'serviceId' | 'assignedUserId';
/** Empresas lidas e seus fusos. Cada definição liga `report_scope scoped` à empresa da própria linha. */
type Scope = { userId: string; companyIds: string[]; cte: SQL; timezone: string | null };
const idList = (ids: readonly string[]) => sql.join(ids.map((id) => sql`${id}::uuid`), sql`, `);
const withRows = (scope: Scope, d: Definition) => sql`WITH report_scope AS (${scope.cte}), report_rows AS (${d.rows})`;

/** Versão da consulta: usuário, assunto, empresas e filtros canônicos, sem limite nem cursor. */
export function reportScopeVersion(userId: string, type: ReportType, companyIds: readonly string[], input: ReportInput) {
  const { cursor: _cursor, limit: _limit, ...filters } = input;
  const canonical = Object.fromEntries(Object.entries(filters).filter(([, value]) => value !== undefined).sort(([left], [right]) => (left < right ? -1 : 1)));
  return createHash('sha256').update(JSON.stringify({ userId, type, companyIds: [...companyIds].sort(), filters: canonical })).digest('hex');
}
const all = (terms: SQL[]) => sql.join(terms.map((term) => sql`(${term})`), sql` AND `);
const iso = (column: SQL) => sql`to_char(${column} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`;
const textMatch = (input: ReportInput, columns: SQL[]) => input.search
  ? sql`(${sql.join(columns.map((column) => sql`position(lower(${input.search}) in lower(coalesce(${column}::text,''))) > 0`), sql` OR `)})`
  : sql`TRUE`;

@Injectable()
export class ReportsReadService {
  constructor(@Inject(DatabaseService) private readonly database: DatabaseService, @Inject(CrmPolicyService) private readonly policy: CrmPolicyService) {}

  private period(column: SQL, input: ReportInput, calendarDate = false) {
    if (!input.from || !input.to) return sql`TRUE`;
    return calendarDate ? sql`${column} >= ${input.from}::date AND ${column} <= ${input.to}::date`
      : sql`${column} >= (${input.from}::date::timestamp AT TIME ZONE scoped.timezone)
          AND ${column} < ((${input.to}::date + 1)::timestamp AT TIME ZONE scoped.timezone)`;
  }

  private validate(type: ReportType, input: ReportInput) {
    const catalog = type === 'customers' || type === 'service-catalog';
    if (!catalog && (!input.from || !input.to)) throw new BadRequestException('Informe o período do relatório');
    const statuses = catalog ? ['ALL', 'ACTIVE', 'INACTIVE'] : type === 'meetings' ? ['ALL', 'SCHEDULED', 'COMPLETED', 'CANCELED', 'NO_SHOW'] : ['ALL'];
    if (!statuses.includes(input.status)) throw new BadRequestException('Situação inválida para este relatório');
    const supported: Record<ReportType, string[]> = {
      'closed-services': ['customerId', 'serviceId', 'assignedUserId'],
      'service-receipts': ['customerId', 'assignedUserId', 'paymentMethod'],
      'lead-entries': ['serviceId', 'assignedUserId', 'captureKind', 'utmSource', 'utmCampaign', 'sourceFormReference'],
      customers: [], 'service-catalog': [], meetings: ['assignedUserId'],
      'disqualification-rate': ['serviceId', 'assignedUserId', 'captureKind', 'utmSource', 'utmCampaign', 'sourceFormReference'],
      'loss-rate': ['serviceId', 'assignedUserId', 'captureKind', 'utmSource', 'utmCampaign', 'sourceFormReference'],
    };
    for (const field of ['customerId', 'serviceId', 'assignedUserId', 'captureKind', 'utmSource', 'utmCampaign', 'sourceFormReference', 'paymentMethod'] as const) {
      if (input[field] && !supported[type].includes(field)) throw new BadRequestException(`Filtro ${field} indisponível neste relatório`);
    }
  }

  /** Termos do responsável: na consulta consolidada valem só nas empresas em que o filtro é permitido (E(X)). */
  private responsible(column: SQL, input: ReportInput, assigned?: readonly string[]): SQL[] {
    if (!input.assignedUserId) return [];
    const terms = [sql`${column} = ${input.assignedUserId}::uuid`];
    if (assigned) terms.push(sql`scoped.company_id IN (${idList(assigned)})`);
    return terms;
  }

  private crmTerms(input: ReportInput, entryService = false, assigned?: readonly string[]) {
    const terms: SQL[] = [sql`TRUE`, ...this.responsible(sql`o.assigned_user_id`, input, assigned)];
    if (input.serviceId) terms.push(sql`${entryService ? sql`e.primary_service_id` : sql`o.primary_service_id`} = ${input.serviceId}::uuid`);
    if (input.captureKind) terms.push(sql`e.capture_kind = ${input.captureKind}`);
    if (input.sourceFormReference) terms.push(sql`e.source_form_reference = ${input.sourceFormReference}`);
    if (input.utmSource) terms.push(sql`lower(btrim(e.utm_source)) = lower(${input.utmSource})`);
    if (input.utmCampaign) terms.push(sql`lower(btrim(e.utm_campaign)) = lower(${input.utmCampaign})`);
    terms.push(textMatch(input, [sql`c.name`, sql`o.title`, sql`c.email`]));
    return terms;
  }

  private definition(type: ReportType, input: ReportInput, assigned?: readonly string[]): Definition {
    if (type === 'closed-services') {
      const terms = [sql`s.status = 'CONFIRMED'`, this.period(sql`s.sold_on`, input, true), textMatch(input, [sql`s.customer_name_snapshot`, sql`s.order_code`, sql`s.work_order_number`])];
      if (input.customerId) terms.push(sql`s.customer_id = ${input.customerId}::uuid`);
      terms.push(...this.responsible(sql`s.created_by_user_id`, input, assigned));
      const itemFilter = input.serviceId ? sql`AND i.service_id = ${input.serviceId}::uuid` : sql``;
      if (input.serviceId) terms.push(sql`EXISTS (SELECT 1 FROM sale_items i WHERE i.company_id=s.company_id AND i.sale_id=s.id ${itemFilter})`);
      const value = input.serviceId ? sql`(SELECT sum(i.total_amount) FROM sale_items i WHERE i.company_id=s.company_id AND i.sale_id=s.id ${itemFilter})` : sql`s.total_amount`;
      const paid = sql`(SELECT coalesce(sum(CASE WHEN m.kind='RECEIPT' THEN m.amount ELSE -m.amount END),0)
        FROM receivables r JOIN receivable_movements m ON m.company_id=r.company_id AND m.receivable_id=r.id
        WHERE r.company_id=s.company_id AND r.sale_id=s.id)`;
      return {
        calendarSort: true,
        rows: sql`SELECT s.id, s.sold_on AS "_order", s.sold_on::text AS "_sort", s.sold_on::text AS "soldOn", s.order_code AS "orderCode",
          s.work_order_number AS "workOrderNumber", s.customer_id AS "customerId", s.customer_name_snapshot AS "customerName", u.name AS "userName",
          (${value})::text AS "contractedAmount", s.total_amount::text AS "saleTotalAmount",
          ${input.serviceId ? sql`NULL::text` : sql`(${paid})::text`} AS "receivedAmount",
          ${input.serviceId ? sql`NULL::text` : sql`(s.total_amount - ${paid})::text`} AS "pendingAmount",
          (SELECT coalesce(jsonb_agg(jsonb_build_object('id',i.id,'name',i.service_name_snapshot,'quantity',i.quantity::text,'unitPrice',i.unit_price::text,'totalAmount',i.total_amount::text) ORDER BY i.position),'[]'::jsonb)
            FROM sale_items i WHERE i.company_id=s.company_id AND i.sale_id=s.id ${itemFilter}) AS items
          FROM sales s JOIN report_scope scoped ON scoped.company_id=s.company_id LEFT JOIN users u ON u.id=s.created_by_user_id WHERE ${all(terms)}`,
        summary: sql`SELECT count(*)::int AS "saleCount", coalesce(sum("contractedAmount"::numeric),0)::text AS "contractedAmount",
          ${input.serviceId ? sql`NULL::text` : sql`coalesce(sum("receivedAmount"::numeric),0)::text`} AS "receivedAmount",
          ${input.serviceId ? sql`NULL::text` : sql`coalesce(sum("pendingAmount"::numeric),0)::text`} AS "pendingAmount" FROM report_rows`,
      };
    }
    if (type === 'service-receipts') {
      // Recebimentos de vendas apenas: lançamentos manuais do Financeiro ficam fora deste assunto.
      const terms = [this.period(sql`m.effective_on`, input, true), textMatch(input, [sql`s.customer_name_snapshot`, sql`s.order_code`, sql`s.work_order_number`])];
      if (input.customerId) terms.push(sql`s.customer_id=${input.customerId}::uuid`);
      terms.push(...this.responsible(sql`m.created_by_user_id`, input, assigned));
      if (input.paymentMethod) terms.push(sql`coalesce(m.payment_method, original.payment_method)=${input.paymentMethod}`);
      return {
        calendarSort: true,
        rows: sql`SELECT m.id, m.effective_on AS "_order", m.effective_on::text AS "_sort", m.effective_on::text AS "effectiveOn", m.kind,
          m.amount::text AS amount, (CASE WHEN m.kind='RECEIPT' THEN m.amount ELSE -m.amount END)::text AS "signedAmount",
          coalesce(m.payment_method,original.payment_method) AS "paymentMethod", s.id AS "saleId", s.status AS "saleStatus",
          s.order_code AS "orderCode", s.customer_name_snapshot AS "customerName", p.paycode, u.name AS "userName", m.reference
          FROM receivable_movements m JOIN report_scope scoped ON scoped.company_id=m.company_id
          JOIN receivables r ON r.company_id=m.company_id AND r.id=m.receivable_id
          JOIN sales s ON s.company_id=r.company_id AND s.id=r.sale_id
          JOIN sale_installments p ON p.company_id=r.company_id AND p.sale_id=r.sale_id AND p.id=r.sale_installment_id
          LEFT JOIN receivable_movements original ON original.company_id=m.company_id AND original.receivable_id=m.receivable_id AND original.id=m.reverses_movement_id
          LEFT JOIN users u ON u.id=m.created_by_user_id WHERE ${all(terms)}`,
        summary: sql`SELECT count(*)::int AS "movementCount", coalesce(sum(amount::numeric) FILTER(WHERE kind='RECEIPT'),0)::text AS "grossAmount",
          coalesce(sum(amount::numeric) FILTER(WHERE kind='REVERSAL'),0)::text AS "reversedAmount", coalesce(sum("signedAmount"::numeric),0)::text AS "netAmount" FROM report_rows`,
      };
    }
    if (type === 'customers') {
      const terms = [this.period(sql`c.created_at`, input), textMatch(input, [sql`c.name`, sql`c.email`, sql`c.tax_id`, sql`c.trade_name`])];
      if (input.status !== 'ALL') terms.push(sql`c.status=${input.status}`);
      return { rows: sql`SELECT c.id, c.created_at AS "_order", ${iso(sql`c.created_at`)} AS "_sort", ${iso(sql`c.created_at`)} AS "createdAt", c.name, c.kind, c.status,
        c.trade_name AS "tradeName", c.tax_id AS "taxId", c.email, c.phone, c.street, c.number, c.complement, c.district,
        c.postal_code AS "postalCode", c.city_name AS "cityName", c.state_code AS "stateCode", c.country_code AS "countryCode", scoped.timezone AS "rowTimezone"
        FROM customers c JOIN report_scope scoped ON scoped.company_id=c.company_id WHERE ${all(terms)}`,
        summary: sql`SELECT count(*)::int AS total, count(*) FILTER(WHERE status='ACTIVE')::int AS active, count(*) FILTER(WHERE status='INACTIVE')::int AS inactive FROM report_rows` };
    }
    if (type === 'service-catalog') {
      const terms = [this.period(sql`v.created_at`, input), textMatch(input, [sql`v.name`, sql`v.internal_code`, sql`v.description`])];
      if (input.status !== 'ALL') terms.push(sql`v.status=${input.status}`);
      return { rows: sql`SELECT v.id, v.created_at AS "_order", ${iso(sql`v.created_at`)} AS "_sort", ${iso(sql`v.created_at`)} AS "createdAt", v.name, v.status,
        v.internal_code AS "internalCode", v.description, v.unit_label AS "unitLabel", v.suggested_unit_price::text AS "suggestedUnitPrice",
        v.national_tax_code AS "nationalTaxCode", v.nbs_code AS "nbsCode", scoped.timezone AS "rowTimezone",
        (SELECT string_agg(t.municipality_ibge_code || ':' || t.municipal_tax_code,' | ' ORDER BY t.municipality_ibge_code)
          FROM service_municipal_tax_codes t WHERE t.company_id=v.company_id AND t.service_id=v.id) AS "municipalTaxCodes"
        FROM services v JOIN report_scope scoped ON scoped.company_id=v.company_id WHERE ${all(terms)}`,
        summary: sql`SELECT count(*)::int AS total, count(*) FILTER(WHERE status='ACTIVE')::int AS active, count(*) FILTER(WHERE status='INACTIVE')::int AS inactive FROM report_rows` };
    }
    if (type === 'lead-entries') {
      return { rows: sql`SELECT e.id, e.received_at AS "_order", ${iso(sql`e.received_at`)} AS "_sort", ${iso(sql`e.received_at`)} AS "receivedAt", c.id AS "contactId", c.name AS "contactName", c.email,
        o.id AS "opportunityId", o.title, o.commercial_status AS "commercialStatus", u.name AS "userName", e.capture_kind AS "captureKind",
        e.source_label AS "sourceLabel", e.source_form_reference AS "sourceFormReference", e.utm_source AS "utmSource", e.utm_medium AS "utmMedium",
        e.utm_campaign AS "utmCampaign", e.utm_content AS "utmContent", e.utm_term AS "utmTerm", v.name AS "serviceName", scoped.timezone AS "rowTimezone"
        FROM crm_lead_entries e JOIN report_scope scoped ON scoped.company_id=e.company_id
        JOIN crm_opportunities o ON o.company_id=e.company_id AND o.contact_id=e.contact_id AND o.origin_entry_id=e.id
        JOIN crm_contacts c ON c.company_id=e.company_id AND c.id=e.contact_id
        LEFT JOIN users u ON u.id=o.assigned_user_id LEFT JOIN services v ON v.company_id=e.company_id AND v.id=e.primary_service_id
        WHERE ${all([...this.crmTerms(input, true, assigned), this.period(sql`e.received_at`, input)])}`,
        summary: sql`SELECT count(*)::int AS entries, count(DISTINCT "contactId")::int AS "uniqueLeads" FROM report_rows` };
    }
    if (type === 'meetings') {
      const terms = [this.period(sql`m.starts_at`, input), textMatch(input, [sql`c.name`])];
      terms.push(...this.responsible(sql`m.assigned_user_id`, input, assigned));
      if (input.status !== 'ALL') terms.push(sql`m.status=${input.status}`);
      return { rows: sql`SELECT m.id, m.starts_at AS "_order", ${iso(sql`m.starts_at`)} AS "_sort", ${iso(sql`m.starts_at`)} AS "startsAt", ${iso(sql`m.ends_at`)} AS "endsAt",
        m.status, c.name AS "contactName", c.id AS "contactId", u.name AS "userName", scoped.timezone AS "rowTimezone"
        FROM crm_meetings m JOIN report_scope scoped ON scoped.company_id=m.company_id
        JOIN crm_contacts c ON c.company_id=m.company_id AND c.id=m.contact_id
        JOIN users u ON u.id=m.assigned_user_id WHERE ${all(terms)}`,
        summary: sql`SELECT count(*)::int AS total, count(*) FILTER(WHERE status='COMPLETED')::int AS completed, count(*) FILTER(WHERE status='CANCELED')::int AS canceled,
          count(*) FILTER(WHERE status='NO_SHOW')::int AS "noShow", count(*) FILTER(WHERE status='SCHEDULED')::int AS scheduled FROM report_rows` };
    }
    // Use every actual status change until the period end, including reopenings.
    // Notes/reason edits with kind STATUS_CHANGED but no status transition do not replace a decision.
    const after = sql`coalesce(h.changes->'commercialStatus'->>'after',h.changes->>'after')`;
    const before = sql`coalesce(h.changes->'commercialStatus'->>'before',h.changes->>'before')`;
    return {
      rows: sql`SELECT o.id, last_status.occurred_at AS "_order", ${iso(sql`last_status.occurred_at`)} AS "_sort", ${iso(sql`last_status.occurred_at`)} AS "decidedAt",
        c.id AS "contactId", c.name AS "contactName", o.title, last_status.final_status AS "decisionStatus", o.commercial_status AS "currentStatus",
        u.name AS "userName", e.utm_source AS "utmSource", e.utm_campaign AS "utmCampaign", e.capture_kind AS "captureKind", v.name AS "serviceName",
        coalesce(last_status.changes->'reasonText'->>'after', last_status.changes->'reasonCode'->>'after') AS reason, scoped.timezone AS "rowTimezone"
        FROM crm_opportunities o JOIN report_scope scoped ON scoped.company_id=o.company_id
        JOIN crm_contacts c ON c.company_id=o.company_id AND c.id=o.contact_id
        JOIN crm_lead_entries e ON e.company_id=o.company_id AND e.contact_id=o.contact_id AND e.id=o.origin_entry_id
        LEFT JOIN users u ON u.id=o.assigned_user_id LEFT JOIN services v ON v.company_id=o.company_id AND v.id=o.primary_service_id
        JOIN LATERAL (SELECT h.occurred_at,h.changes,${after} AS final_status FROM crm_activities h
          WHERE h.company_id=o.company_id AND h.opportunity_id=o.id AND h.kind='STATUS_CHANGED'
            AND ${after} IN ('NEW','CONTACTING','QUALIFIED','DISQUALIFIED','LOST','WON') AND ${after} IS DISTINCT FROM ${before}
            AND h.occurred_at < ((${input.to}::date + 1)::timestamp AT TIME ZONE scoped.timezone)
          ORDER BY h.occurred_at DESC,h.recorded_at DESC,h.id DESC LIMIT 1) last_status ON TRUE
        WHERE ${all([...this.crmTerms(input, false, assigned), this.period(sql`last_status.occurred_at`, input), sql`last_status.final_status IN ('WON','LOST','DISQUALIFIED')`])}`,
      summary: sql`SELECT count(*)::int AS decisions, count(*) FILTER(WHERE "decisionStatus"='WON')::int AS won,
        count(*) FILTER(WHERE "decisionStatus"='LOST')::int AS lost, count(*) FILTER(WHERE "decisionStatus"='DISQUALIFIED')::int AS disqualified,
        round(100.0 * count(*) FILTER(WHERE "decisionStatus"=${type === 'loss-rate' ? 'LOST' : 'DISQUALIFIED'}) / nullif(count(*),0),2)::text AS rate FROM report_rows`,
      target: type === 'loss-rate' ? 'LOST' : 'DISQUALIFIED',
    };
  }

  /** Empresas e fusos da leitura. A rota antiga ainda confirma o vínculo ativo pela política do CRM. */
  private async scope(tx: CrmDb, actors: readonly Actor[], legacy: boolean): Promise<Scope> {
    const userId = actors[0].userId;
    const companyIds = actors.map((actor) => actor.companyId).sort();
    const cte = sql`SELECT id AS company_id, timezone FROM companies WHERE id IN (${idList(companyIds)})`;
    if (legacy) return { userId, companyIds, cte, timezone: (await this.policy.access({ companyId: companyIds[0], userId }, 'read', tx)).timezone };
    const zones = await tx.execute(sql`SELECT DISTINCT timezone FROM (${cte}) zones`) as unknown as Array<{ timezone: string }>;
    return { userId, companyIds, cte, timezone: zones.length === 1 ? zones[0].timezone : null };
  }

  /**
   * Cliente, serviço ou responsável do filtro precisam existir numa empresa do escopo com permissão do campo.
   * Devolve E(X): empresas da consulta em que o responsável tem vínculo (em qualquer status, como quem já saiu) e o leitor pode filtrar por responsável.
   * Só elas contribuem com linhas quando o filtro de responsável está presente.
   */
  private async assertFilterScope(tx: CrmDb, actors: readonly Actor[], input: ReportInput): Promise<string[] | undefined> {
    const companiesFor = (field: OptionField) => actors.filter((actor) => can(actor, REPORT_OPTION_PERMISSION[field])).map((actor) => actor.companyId);
    const outOfScope = (field: OptionField, label: string) => new BadRequestException({
      statusCode: 400, code: 'REPORT_FILTER_OUT_OF_SCOPE', field,
      message: `O filtro de ${label} não está disponível nas empresas selecionadas.`,
    });
    const checks: Array<[OptionField, string, string | undefined, (ids: SQL) => SQL]> = [
      ['customerId', 'cliente', input.customerId, (ids) => sql`SELECT 1 FROM customers WHERE id=${input.customerId}::uuid AND company_id IN (${ids})`],
      ['serviceId', 'serviço', input.serviceId, (ids) => sql`SELECT 1 FROM services WHERE id=${input.serviceId}::uuid AND company_id IN (${ids})`],
    ];
    for (const [field, label, value, query] of checks) {
      if (!value) continue;
      const ids = companiesFor(field);
      const found = ids.length ? await tx.execute(query(idList(ids))) : [];
      if (!found.length) throw outOfScope(field, label);
    }
    if (!input.assignedUserId) return undefined;
    const ids = companiesFor('assignedUserId');
    const members = ids.length
      ? await tx.execute(sql`SELECT company_id FROM company_users WHERE user_id=${input.assignedUserId}::uuid AND company_id IN (${idList(ids)})`) as unknown as Array<{ company_id: string }>
      : [];
    if (!members.length) throw outOfScope('assignedUserId', 'responsável');
    return members.map((member) => member.company_id).sort();
  }

  private async query(actors: readonly Actor[], consolidated: boolean, type: ReportType, input: ReportInput) {
    this.validate(type, input);
    return this.database.db.transaction(async (tx) => {
      const scope = await this.scope(tx, actors, !consolidated);
      const assigned = consolidated ? await this.assertFilterScope(tx, actors, input) : undefined;
      const d = this.definition(type, input, assigned);
      const { cursor, limit, ...filters } = input;
      const scopeVersion = reportScopeVersion(scope.userId, type, scope.companyIds, input);
      const hash = consolidated ? scopeVersion : createHash('sha256').update(JSON.stringify({ companyId: scope.companyIds[0], userId: scope.userId, type, filters })).digest('hex');
      let position: { sort: string; id: string } | null = null;
      if (cursor) {
        try { const decoded=reportCursorSchema.parse(JSON.parse(Buffer.from(cursor,'base64url').toString('utf8'))); if(decoded.hash!==hash) throw new Error(); position=decoded; }
        catch {
          if (consolidated) throw new BadRequestException({ statusCode: 400, code: 'REPORT_CURSOR_INVALID', message: 'Cursor inválido para este relatório e filtros' });
          throw new BadRequestException('Cursor inválido para este relatório e filtros');
        }
      }
      const [summary] = await tx.execute(sql`${withRows(scope, d)} ${d.summary}`);
      const rows = await tx.execute(sql`${withRows(scope, d)} SELECT * FROM report_rows
        WHERE ${d.target ? sql`"decisionStatus"=${d.target}` : sql`TRUE`}
          ${position ? sql`AND ("_order",id)<(${d.calendarSort ? sql`${position.sort}::date` : sql`${position.sort}::timestamptz`},${position.id}::uuid)` : sql``}
        ORDER BY "_order" DESC,id DESC LIMIT ${limit+1}`) as unknown as ReportRow[];
      const page=rows.slice(0,limit), last=page.at(-1);
      // O fuso de cada linha só serve à consulta consolidada; a rota antiga conserva o contrato.
      const items = page.map(({ _sort: _internal, _order: _date, rowTimezone, ...row }) => (consolidated && rowTimezone ? { ...row, rowTimezone } : row));
      return { summary, items,
        nextCursor: rows.length>limit && last ? Buffer.from(JSON.stringify({ sort:last._sort,id:last.id,hash })).toString('base64url') : null,
        filters, generatedAt:new Date().toISOString(), timezone:scope.timezone, visibility:'COMPANY' as const, companyIds: scope.companyIds, scopeVersion };
    },{ isolationLevel:'repeatable read' });
  }

  async read(actor: Actor, type: ReportType, input: ReportInput, entry: string) {
    requireReportView(actor, type, entry);
    const { companyIds: _companyIds, scopeVersion: _scopeVersion, ...result } = await this.query([actor], false, type, input);
    return result;
  }

  /** Leitura consolidada de empresas já autorizadas pelo `CompanyScopeGuard`. */
  async readOverview(actors: readonly Actor[], mode: 'all' | 'explicit', type: ReportType, input: ReportInput, entry: string) {
    return this.query(reportViewActors(actors, type, mode, entry), true, type, input);
  }

  /**
   * Autoriza uma exportação consolidada. A versão da consulta precisa coincidir com o conjunto
   * hoje autorizado e todas as empresas do resultado precisam permitir a exportação: o arquivo
   * nunca é reduzido em silêncio.
   */
  authorizeOverviewExport(actors: readonly Actor[], mode: 'all' | 'explicit', type: ReportType, input: ReportInput, scopeVersion: string, entry: string): readonly Actor[] {
    const viewActors = reportViewActors(actors, type, mode, entry);
    if (scopeVersion !== reportScopeVersion(viewActors[0].userId, type, viewActors.map((actor) => actor.companyId), input)) {
      throw new ConflictException({ statusCode: 409, code: 'REPORT_SCOPE_CHANGED', message: 'O acesso às empresas mudou. Atualize o relatório para exportar.' });
    }
    for (const actor of viewActors) requireReportExport(actor, type, entry);
    return viewActors;
  }

  private pdfTarget(d: Definition) { return d.target ? sql`"decisionStatus"=${d.target}` : sql`TRUE`; }

  /** Linhas e resumo do PDF. Os atores já foram autorizados pelo chamador. */
  async readAllFor(actors: readonly Actor[], consolidated: boolean, type: ReportType, input: ReportInput, maxRows: number) {
    this.validate(type, input);
    return this.database.db.transaction(async (tx) => {
      const scope = await this.scope(tx, actors, !consolidated);
      const assigned = consolidated ? await this.assertFilterScope(tx, actors, input) : undefined;
      const d = this.definition(type, input, assigned);
      const [summary] = await tx.execute(sql`${withRows(scope, d)} ${d.summary}`);
      const rows = await tx.execute(sql`${withRows(scope, d)} SELECT * FROM report_rows
        WHERE ${this.pdfTarget(d)}
        ORDER BY "_order" DESC,id DESC LIMIT ${maxRows + 1}`) as unknown as ReportRow[];
      if (rows.length > maxRows) throw new UnprocessableEntityException(`O PDF aceita até ${maxRows} linhas. Reduza o período ou refine os filtros.`);
      return {
        summary: summary as Record<string, unknown>,
        rows: rows.map(({ _sort: _internal, _order: _date, ...row }) => row as Record<string, unknown> & { id: string }),
        timezone: scope.timezone, companyIds: scope.companyIds,
      };
    }, { isolationLevel: 'repeatable read' });
  }

  async readAll(actor: Actor, type: ReportType, input: ReportInput, maxRows: number, entry: string) {
    requireReportExport(actor, type, entry);
    return this.readAllFor([actor], false, type, input, maxRows);
  }

  async countRowsFor(actors: readonly Actor[], consolidated: boolean, type: ReportType, input: ReportInput): Promise<number> {
    this.validate(type, input);
    return this.database.db.transaction(async (tx) => {
      const scope = await this.scope(tx, actors, !consolidated);
      const assigned = consolidated ? await this.assertFilterScope(tx, actors, input) : undefined;
      const d = this.definition(type, input, assigned);
      const [row] = await tx.execute(sql`${withRows(scope, d)} SELECT count(*)::int AS total FROM report_rows WHERE ${this.pdfTarget(d)}`);
      return Number(row.total);
    }, { isolationLevel: 'repeatable read' });
  }

  async countPdfRows(actor: Actor, type: ReportType, input: ReportInput, entry: string): Promise<number> {
    requireReportExport(actor, type, entry);
    return this.countRowsFor([actor], false, type, input);
  }

  /** Percorre em lotes o catálogo filtrado. Os atores já foram autorizados pelo chamador. */
  async exportRowsFor(actors: readonly Actor[], consolidated: boolean, type: CatalogReport, input: ReportInput, maxRows: number, onRows: (rows: ReportRow[])=>Promise<void>) {
    this.validate(type, input);
    await this.database.db.transaction(async(tx)=>{
      const scope = await this.scope(tx, actors, !consolidated);
      const assigned = consolidated ? await this.assertFilterScope(tx, actors, input) : undefined;
      const d = this.definition(type, input, assigned);
      const [count]=await tx.execute(sql`${withRows(scope, d)} SELECT count(*)::int AS total FROM report_rows`);
      if(Number(count.total)>maxRows) throw new BadRequestException(`A exportação aceita até ${maxRows} registros. Refine os filtros.`);
      let last:ReportRow|undefined;
      do {
        const rows=await tx.execute(sql`${withRows(scope, d)} SELECT * FROM report_rows
          ${last ? sql`WHERE ("_order",id)<(${last._sort}::timestamptz,${last.id}::uuid)` : sql``}
          ORDER BY "_order" DESC,id DESC LIMIT 500`) as unknown as ReportRow[];
        if(!rows.length) break;
        await onRows(rows); last=rows.at(-1);
        if(rows.length<500) break;
      } while(last);
    },{ isolationLevel:'repeatable read' });
  }

  async exportRows(actor: Actor, type: CatalogReport, input: ReportInput, maxRows: number, onRows: (rows: ReportRow[])=>Promise<void>, entry: string) {
    requireReportExport(actor, type, entry);
    await this.exportRowsFor([actor], false, type, input, maxRows, onRows);
  }

  async options(actor: Actor, input: { field:OptionField; search:string; limit:number }, entry: string) {
    requirePermission(actor, REPORT_OPTION_PERMISSION[input.field], entry);
    const a=await this.policy.access({ companyId: actor.companyId, userId: actor.userId }, 'read');
    const query=input.field==='customerId' ? sql`SELECT id,name FROM customers WHERE company_id=${a.companyId}::uuid AND position(lower(${input.search}) in lower(name))>0 ORDER BY name,id LIMIT ${input.limit}`
      : input.field==='serviceId' ? sql`SELECT id,name FROM services WHERE company_id=${a.companyId}::uuid AND position(lower(${input.search}) in lower(name))>0 ORDER BY name,id LIMIT ${input.limit}`
      : sql`SELECT u.id,u.name FROM company_users cu JOIN users u ON u.id=cu.user_id WHERE cu.company_id=${a.companyId}::uuid
          AND position(lower(${input.search}) in lower(u.name))>0 ORDER BY u.name,u.id LIMIT ${input.limit}`;
    return {items:await this.database.db.execute(query)};
  }

  /** Opções do filtro nas empresas do assunto em que o usuário pode usar o campo. */
  async optionsOverview(actors: readonly Actor[], mode: 'all' | 'explicit', type: ReportType, input: { field: OptionField; search: string; limit: number }, entry: string) {
    const viewActors = reportViewActors(actors, type, mode, entry);
    const permission = REPORT_OPTION_PERMISSION[input.field];
    if (mode === 'explicit') for (const actor of viewActors) requirePermission(actor, permission, entry);
    const optionActors = viewActors.filter((actor) => can(actor, permission));
    if (!optionActors.length) throw new PermissionDeniedException(permission);
    const ids = idList(optionActors.map((actor) => actor.companyId).sort());
    const match = (column: SQL) => sql`position(lower(${input.search}) in lower(${column}))>0`;
    const query = input.field === 'customerId'
      ? sql`SELECT c.id, c.name, co.trade_name AS "companyName" FROM customers c JOIN companies co ON co.id=c.company_id WHERE c.company_id IN (${ids}) AND ${match(sql`c.name`)} ORDER BY c.name, c.id LIMIT ${input.limit}`
      : input.field === 'serviceId'
        ? sql`SELECT v.id, v.name, co.trade_name AS "companyName" FROM services v JOIN companies co ON co.id=v.company_id WHERE v.company_id IN (${ids}) AND ${match(sql`v.name`)} ORDER BY v.name, v.id LIMIT ${input.limit}`
        : sql`SELECT DISTINCT u.id, u.name FROM company_users cu JOIN users u ON u.id=cu.user_id WHERE cu.company_id IN (${ids}) AND ${match(sql`u.name`)} ORDER BY u.name, u.id LIMIT ${input.limit}`;
    return { items: await this.database.db.execute(query), companyIds: optionActors.map((actor) => actor.companyId).sort() };
  }
}
