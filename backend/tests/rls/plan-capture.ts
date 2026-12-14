// backend/tests/rls/plan-capture.ts
import type { Sql } from 'postgres';
import { contextualClient } from '../../src/database/contextual-client.js';
import { runWithContext, type TenantContext } from '../../src/database/tenant-context.js';
import type { RecordedQuery } from '../helpers/crm-test-env.js';

/** SQL real enviado pelo papel app, gravado por `recordAppQueries` (harness). */
export type { RecordedQuery as CapturedQuery } from '../helpers/crm-test-env.js';
type PlanNode = { 'Node Type': string; 'Relation Name'?: string; 'Index Name'?: string; 'Index Cond'?: string; Plans?: PlanNode[] };

/** R9: policy como condição de índice sobre o InitPlan (avaliada uma vez). PG 17/18: "(InitPlan N).colM". */
const POLICY = /company_id = ANY \(\(InitPlan \d+\)\.col\d+\)/;

/**
 * Nós de acesso, na ordem: "Index Scan customers (customers_company_name_id_idx) [policy]". Inclui o Bitmap Index Scan
 * (tem índice, não tem relação); "[policy]" marca a policy no Index Cond do próprio nó.
 */
export function scanNodes(node: PlanNode, out: string[] = []): string[] {
  if (node['Relation Name'] || node['Index Name']) {
    const relation = node['Relation Name'] ? ` ${node['Relation Name']}` : '';
    const index = node['Index Name'] ? ` (${node['Index Name']})` : '';
    out.push(`${node['Node Type']}${relation}${index}${POLICY.test(node['Index Cond'] ?? '') ? ' [policy]' : ''}`);
  }
  for (const child of node.Plans ?? []) scanNodes(child, out);
  return out;
}

/** Estrutura sem o nome do índice nem a marca da policy: o que o F7 compara entre os planos com e sem RLS (R26). */
export const planShape = (nodes: string[]) => nodes.map((node) => node.replace(/ \([^)]*\)/, '').replace(' [policy]', ''));

async function explainRoot(sql: Sql, captured: RecordedQuery): Promise<PlanNode> {
  const [row] = await sql.begin(async (tx) => {
    await tx.unsafe('set local enable_seqscan = off');
    return tx.unsafe(`explain (format json) ${captured.query}`, captured.parameters as never[]);
  });
  return (row['QUERY PLAN'] as { Plan: PlanNode }[])[0].Plan;
}

/** Plano com `enable_seqscan = off`; compara estrutura e índices, não custo (R26). */
export async function planOf(sql: Sql, captured: RecordedQuery) {
  return scanNodes(await explainRoot(sql, captured));
}

/** Plano como gestaonf_app, com o contexto aplicado como em produção. */
export function planAsApp(appClient: Sql, context: TenantContext, captured: RecordedQuery) {
  return runWithContext(context, () => planOf(contextualClient(appClient), captured));
}

/** O mesmo SQL explicado como dono (sem RLS) e como gestaonf_app com o contexto da requisição. */
export async function comparePlans(admin: Sql, appClient: Sql, context: TenantContext, captured: RecordedQuery) {
  return { withoutRls: await planOf(admin, captured), withRls: await planAsApp(appClient, context, captured) };
}

/**
 * Spec 01, T-F7: Seq Scan, ou varredura de índice sem Index Cond (varredura completa do índice). O `enable_seqscan = off`
 * não elimina nenhuma das duas quando nenhum índice serve ao filtro.
 */
export function unboundedScans(node: PlanNode, out: string[] = []): string[] {
  const type = node['Node Type'];
  if (type === 'Seq Scan' || (/Index (Only )?Scan$/.test(type) && !node['Index Cond'])) {
    out.push(`${type}${node['Relation Name'] ? ` ${node['Relation Name']}` : ''}${node['Index Name'] ? ` (${node['Index Name']})` : ''}`);
  }
  for (const child of node.Plans ?? []) unboundedScans(child, out);
  return out;
}

/** Varreduras sem limite do mesmo SQL como dono (sem RLS) e como gestaonf_app com o contexto da requisição. */
export async function compareUnbounded(admin: Sql, appClient: Sql, context: TenantContext, captured: RecordedQuery) {
  return {
    withoutRls: unboundedScans(await explainRoot(admin, captured)),
    withRls: unboundedScans(await runWithContext(context, () => explainRoot(contextualClient(appClient), captured))),
  };
}

/**
 * Spec 03, R11: páginas lidas (shared hit + read) pelo SQL executado com as configurações de produção, numa transação desfeita.
 * Mede o trabalho, que não depende do desempate do planner entre Bitmap e Index Scan nem entre índices equivalentes.
 */
async function analyzedBuffers(sql: Sql, captured: RecordedQuery): Promise<number> {
  type Buffers = { 'Shared Hit Blocks'?: number; 'Shared Read Blocks'?: number };
  const rollback = new Error('rollback');
  let plan: Buffers | undefined;
  await sql.begin(async (tx) => {
    const [row] = await tx.unsafe(`explain (analyze, buffers, format json) ${captured.query}`, captured.parameters as never[]);
    plan = (row['QUERY PLAN'] as { Plan: Buffers }[])[0].Plan;
    throw rollback;
  }).catch((error: unknown) => { if (error !== rollback) throw error; });
  return (plan?.['Shared Hit Blocks'] ?? 0) + (plan?.['Shared Read Blocks'] ?? 0);
}

/** O mesmo SQL executado como dono (sem RLS) e como gestaonf_app com o contexto da requisição. */
export async function compareBuffers(admin: Sql, appClient: Sql, context: TenantContext, captured: RecordedQuery) {
  return {
    withoutRls: await analyzedBuffers(admin, captured),
    withRls: await runWithContext(context, () => analyzedBuffers(contextualClient(appClient), captured)),
  };
}
