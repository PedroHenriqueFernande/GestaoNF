// backend/tests/rls/source-rules.test.ts
import { spawnSync } from 'node:child_process';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createTestDatabase } from '../helpers/crm-test-env.js';

const BACKEND = fileURLToPath(new URL('../../', import.meta.url));
const sources = (dir: string): string[] => readdirSync(dir).flatMap((name) => {
  const path = join(dir, name);
  return statSync(path).isDirectory() ? sources(path) : path.endsWith('.ts') ? [relative(BACKEND, path).replaceAll('\\', '/')] : [];
});
const ALL = [...sources(join(BACKEND, 'src')), ...sources(join(BACKEND, 'scripts'))];
const read = (file: string) => readFileSync(join(BACKEND, file), 'utf8');

/** F2: quem pode falar com o pool system (Spec mestra 3.3). Toda inclusão exige motivo na Spec do domínio. */
const SYSTEM_ALLOWLIST = new Set([
  'src/database/system-database.service.ts', // definição do pool
  'src/database/database.module.ts',         // registro no módulo
  'src/main.ts', 'src/worker-main.ts',        // só exigem a variável no boot
  'scripts/db-bootstrap-roles.ts',            // lê nome e senha do papel
  'scripts/users-preflight.ts', 'scripts/whatsapp-cutover.ts', // scripts de operador (R18)
  'scripts/ibs-cbs-backfill.ts',              // script de operador do backfill IBS/CBS (Spec IBS/CBS 6.4; Spec Mestra 3.3)
  'scripts/simples-tax-backfill.ts',          // script de operador do preenchimento da alíquota do Simples (Spec Anexo IV D9, §6)
  'src/fiscal/accountant-xml-candidates.ts',  // varredura do XML ao contador (Spec RLS 01, R25 e R29)
  'src/users/invitation-expiry-candidates.ts', // varredura de convites vencidos (Spec 02, R7)
  'src/files/file-cleanup.ts',                // varredura de arquivos (Spec RLS 03, R2)
  'src/crm/meeting-reminder-candidates.ts',   // varredura de lembretes (Spec RLS 04, R3)
  'src/companies/company-logo-cleanup.ts',    // varredura do logo (Spec RLS 04, R4)
  'src/jobs/nfse-outbox.ts',                  // claim e estado do outbox de NFS-e (Spec RLS 05, R1)
  'src/fiscal/nfse-alert-candidates.ts',      // varredura de alertas de NFS-e (Spec RLS 05, R2)
]);

describe('F2: uso do pool system', () => {
  it('só nos arquivos da allowlist', () => {
    const offenders = ALL.filter((file) => /SystemDatabaseService|SYSTEM_DATABASE_URL|SYSTEM_SQL_CLIENT/.test(read(file)) && !SYSTEM_ALLOWLIST.has(file));
    expect(offenders).toEqual([]);
  });
});

describe('F3: sem SET de sessão', () => {
  it('contexto só por SET LOCAL em tenant-context.ts; nada de set_config, SET SESSION, SET app., RESET ALL ou RESET app.', () => {
    expect(ALL.filter((file) => /set_config\s*\(/i.test(read(file)))).toEqual([]);
    expect(ALL.filter((file) => /\bSET\s+LOCAL\s+app\./i.test(read(file)) && file !== 'src/database/tenant-context.ts')).toEqual([]);
    expect(ALL.filter((file) => /\bSET\s+(SESSION\b|app\.)|\bRESET\s+(ALL\b|app\.)/i.test(read(file)))).toEqual([]);
  });
});

describe('T-E6: scripts de operador no papel system', () => {
  let env: Awaited<ReturnType<typeof createTestDatabase>>;
  beforeAll(async () => { env = await createTestDatabase('rls_scripts'); await env.migrate(); });
  afterAll(async () => { await env?.drop(); });

  it('não leem DATABASE_URL nem MIGRATION_DATABASE_URL', () => {
    for (const file of ['scripts/users-preflight.ts', 'scripts/whatsapp-cutover.ts', 'scripts/ibs-cbs-backfill.ts', 'scripts/simples-tax-backfill.ts']) {
      expect(read(file)).toContain('SYSTEM_DATABASE_URL');
      expect(read(file)).not.toMatch(/(?<![A-Z_])DATABASE_URL/);
      expect(read(file)).not.toContain('MIGRATION_DATABASE_URL');
    }
  });
  it('users-preflight roda como gestaonf_system', () => {
    const result = spawnSync('npx', ['tsx', 'scripts/users-preflight.ts'], {
      cwd: BACKEND, encoding: 'utf8', shell: process.platform === 'win32', env: { ...process.env, SYSTEM_DATABASE_URL: env.systemUrl },
    });
    expect(result.status).toBe(0);
    expect(result.stdout).toContain('Empresas verificadas: 0');
  }, 60_000);
});

describe('Spec 01: T-L7d, só os três pontos de inclusão gravam vínculo ativo', () => {
  it('insert em companyUsers ou reativação só em companies.service e users.service, ambos com o limite', () => {
    const allowed = new Set(['src/companies/companies.service.ts', 'src/users/users.service.ts']);
    const writers = ALL.filter((file) => /\.insert\(companyUsers\)|\.update\(companyUsers\)\.set\(\{[^}]*status:\s*'ACTIVE'/.test(read(file)));
    expect(writers.filter((file) => !allowed.has(file))).toEqual([]);
    for (const file of allowed) expect(read(file)).toContain('assertCompanyLimit(');
  });

  it('INSERT INTO company_users em SQL só no pagamento recebido (que nunca recusa, mas alerta); o checkout da empresa nova aplica o limite', () => {
    // Spec Planos 11.1 (B1, E19): applyPayment cria a empresa no webhook, e pagamento recebido não é recusado; acima do limite sai o alerta.
    const writers = ALL.filter((file) => /INSERT\s+INTO\s+company_users/i.test(read(file)));
    expect(writers).toEqual(['src/billing/billing-payment.ts']);
    expect(read('src/billing/billing-payment.ts')).toContain('billing_company_limit_exceeded');
    expect(read('src/billing/billing-checkout.service.ts')).toContain('assertCompanyLimit(');
  });
});

/** Spec Planos 11.6: as 7 tabelas de billing não têm RLS nesta entrega; só estes arquivos falam com elas. */
describe('Planos e Cobrança: acesso às tabelas de billing (Spec Planos 11.6)', () => {
  it('só o módulo billing, os workers de billing e os pontos de acesso por empresa citam as 7 tabelas', () => {
    const allowed = (file: string) => file.startsWith('src/billing/') || /^src\/jobs\/billing-[a-z-]+\.service\.ts$/.test(file)
      || ['src/accounts/account-policy.ts', 'src/accounts/accounts.service.ts', 'src/companies/companies.service.ts'].includes(file);
    const tables = /\b(company_plans|billing_charges|billing_pix_authorizations|billing_webhook_events|billing_effects|billing_plan_events|billing_checkout_requests|companyPlans|billingCharges|billingPixAuthorizations|billingWebhookEvents|billingEffects|billingPlanEvents|billingCheckoutRequests)\b/;
    expect(ALL.filter((file) => tables.test(read(file)) && !allowed(file))).toEqual([]);
  });
});

describe('Spec 01: T-L8, origem de accountIds (R4)', () => {
  it('accountIds não vazio só nos arquivos da allowlist', () => {
    const ACCOUNT_IDS_ALLOWLIST = new Set([
      'src/users/users.service.ts',           // R4a (asOwner), R4c (convite), R4e (contratação devolvida pela varredura no system)
      'src/emails/email-dispatch.service.ts', // R4g (contratação da empresa da linha de convite)
      'src/companies/companies.service.ts',   // R4d (passo 2 da criação)
      'src/assistant/actions/action.service.ts', // R4b (Actor titular)
      'src/accounts/accounts.service.ts',     // R4f (applySubscription)
      'src/billing/billing-context.ts',       // Spec Planos 11.6 (E19): runAsPlanJob e runAsAccountOwner, único arquivo do billing
    ]);
    const offenders = ALL.filter((file) => /accountIds:\s*\[(?!\s*\])/.test(read(file)) && !ACCOUNT_IDS_ALLOWLIST.has(file));
    expect(offenders).toEqual([]);
  });

  it('billing-context (runAsAccountOwner e runAsPlanJob) só é importado pelos arquivos da allowlist, que conferem a titularidade antes', () => {
    // Esses contextos dão leitura da contratação inteira e escrita em company_users: quem importa precisa conferir a titularidade
    // (assertPlanOwner, ownedAccountOfCompany) ou já conhecer o plano pelo evento assinado (webhook e efeitos). Incluir aqui exige motivo na Spec.
    const BILLING_CONTEXT_ALLOWLIST = new Set([
      'src/billing/billing-checkout.service.ts', // checkout e pay (titular conferido) e issueCharge (plano da cobrança)
      'src/billing/billing-plans.service.ts',    // cancel e undoCancel (assertPlanOwner)
      'src/billing/billing-views.ts',            // listPlans (contratações do próprio titular)
      'src/billing/billing-webhook.service.ts',  // worker do webhook (plano conhecido pelo evento)
      'src/billing/billing-effects.service.ts',  // applyPayment (plano do efeito)
    ]);
    const importsContext = /(?:from|import)\s*\(?\s*['"][^'"]*billing-context(?:\.js)?['"]/;
    const importers = ALL.filter((file) => importsContext.test(read(file)));
    expect(importers.filter((file) => !BILLING_CONTEXT_ALLOWLIST.has(file))).toEqual([]);
    // a allowlist não pode ficar com sobras: cada arquivo listado importa de fato
    expect([...BILLING_CONTEXT_ALLOWLIST].filter((file) => !importers.includes(file))).toEqual([]);
  });
});

describe('R11 (Spec RLS 04): origem do contexto público', () => {
  it("kind: 'public' só no formulário público e no aceite de convite", () => {
    const PUBLIC_ALLOWLIST = new Set(['src/crm/form-submission.service.ts', 'src/users/users.service.ts']);
    const offenders = ALL.filter((file) => /kind:\s*'public'/.test(read(file)) && !PUBLIC_ALLOWLIST.has(file));
    expect(offenders).toEqual([]);
  });
});
