import { BadRequestException, ConflictException, Inject, Injectable, NotFoundException } from '@nestjs/common';
import { companies, companyFiscalCertificates, companyUsers } from '@gestaonf/database/schema';
import { ALL_PERMISSIONS } from '@gestaonf/permissions';
import { and, eq, inArray, sql } from 'drizzle-orm';
import type { z } from 'zod';
import { isValidCnpj } from '../customers/tax-id.js';
import { DatabaseService } from '../database/database.module.js';
import { runWithContext } from '../database/tenant-context.js';
import type { createCompanySchema, updateCompanySchema } from './companies.schemas.js';
import { AccountsService } from '../accounts/accounts.service.js';
import { violatedConstraint } from '../common/validate.js';
import { companyBillingBlocks } from '../billing/billing-views.js';
import { PlanRequiredException, PlanTaxIdMismatchException, TaxIdInUseException, TaxIdLockedException, TaxIdRequiredException } from '../billing/billing-errors.js';
import { billingEnabled, PRE_BILLING_REASON } from '../billing/billing.config.js';
import { assertCompanyLimit, precheckCompanyLimit } from '../permissions/company-limit.js';
import { presentMembership, requireMembershipPermission, resolveCompanyList, resolveMemberships, runAsMember } from '../permissions/permission-resolver.js';
import { SPECIAL_TAX_REGIME, simplesTaxationRegimeFor } from '../fiscal/simples-regime.js';

/** O GestãoNF só atende pessoa jurídica: toda empresa é gravada como PJ, com CNPJ. */
const COMPANY_KIND = 'PJ';

type CompanyTx = Parameters<Parameters<DatabaseService['db']['transaction']>[0]>[0];

/** Regimes que o usuário não escolhe: sempre gravados conforme o enquadramento no Simples. */
function fixedTaxRegimes(simplesNationalOption: string | null | undefined) {
  return { simplesTaxationRegime: simplesTaxationRegimeFor(simplesNationalOption), specialTaxRegime: SPECIAL_TAX_REGIME };
}

/** O anexo do Fator R é só da ME/EPP: fora dela (MEI ou sem enquadramento) fica sempre vazio. */
function fatorRAnnexFor(simplesNationalOption: string | null | undefined) {
  return simplesNationalOption === '3' ? {} : { fatorRAnnex: null };
}

/**
 * Transição D9 (Spec Anexo IV): a tela antiga envia a chave; não grava mais. A Alíquota do Simples mora só no controle tributário;
 * a coluna da empresa fica como está (remoção em limpeza futura) e o GET continua a devolvendo.
 */
function withoutSimplesTotalTax<T extends { simplesTotalTaxPercent?: unknown }>(input: T): Omit<T, 'simplesTotalTaxPercent'> {
  const { simplesTotalTaxPercent: _legacy, ...values } = input;
  return values;
}

@Injectable()
export class CompaniesService {
  constructor(@Inject(DatabaseService) private readonly database: DatabaseService, @Inject(AccountsService) private readonly accounts: AccountsService) {}

  async list(userId: string) {
    const entries = await resolveCompanyList(this.database.db, userId);
    if (!entries.length) return [];
    const ids = entries.map(entry => entry.membership.actor.companyId);
    // R10: a leitura e os bloqueios de cobrança rodam com as empresas do resolvedor no contexto.
    const { rows, blocks } = await runAsMember(userId, entries.map(entry => entry.membership), async () => ({
      rows: await this.database.db.select({ id: companies.id, tradeName: companies.tradeName, accountId: companies.accountId, logoId: companies.logoId })
        .from(companies).where(inArray(companies.id, ids)),
      blocks: await companyBillingBlocks(this.database.db, ids, userId, new Date()),
    }));
    const byId = new Map(rows.map(row => [row.id, row]));
    return entries.flatMap(({ membership, access }) => {
      const row = byId.get(membership.actor.companyId);
      return row ? [{ ...row, ...presentMembership(membership), access, billing: blocks.get(row.id) ?? null }] : [];
    });
  }

  async get(companyId: string, userId: string) {
    const [membership] = await resolveMemberships(this.database.db, userId, [companyId]);
    const [company] = membership ? await this.database.db.select().from(companies).where(eq(companies.id, companyId)).limit(1) : [];
    if (!membership || !company) throw new NotFoundException('Empresa não encontrada');
    return { ...company, ...presentMembership(membership) };
  }

  async create(userId: string, input: z.output<typeof createCompanySchema>) {
    this.validateTaxId(input.taxId);
    this.validateTaxRegime(input.simplesNationalOption, input.simplesIbsCbsRegime);
    // R12, passo 1: a vaga vem de company_plans (Spec Planos 11.7); com a cobrança desligada e sem contratação informada, usa a padrão já ACTIVE (idempotente).
    // Pré-checagem sem trava: o limite vem antes da contratação e da vaga (decisão do Pedro); a garantia é o assertCompanyLimit do passo 2, depois da trava da contratação (R22).
    // Não troque por assertCompanyLimit aqui: inverte as travas e dá deadlock.
    await precheckCompanyLimit(this.database.db, userId);
    const accountId = await this.database.db.transaction((tx) => billingEnabled() || input.accountId
      ? this.accounts.planSlotAccount(tx, userId, input.accountId)
      : this.accounts.defaultPlansAccount(tx, userId, input.tradeName));
    // Passo 2: contexto da contratação (origem R4d). Revalida o titular com trava; o limite (R21) vem antes da vaga (Spec Planos 11.1, B1).
    const company = await runWithContext({ kind: 'user', userId, companyIds: [], accountIds: [accountId] }, () => this.database.db.transaction(async (tx) => {
      await this.accounts.owner(accountId, userId, tx, true, true);
      await assertCompanyLimit(tx, userId, 'create', [], 1);
      const [created] = await tx.insert(companies).values({ ...withoutSimplesTotalTax(input), ...fixedTaxRegimes(input.simplesNationalOption), ...fatorRAnnexFor(input.simplesNationalOption), accountId, kind: COMPANY_KIND }).returning();
      // RN-05, Spec Planos 14: consumo atômico da vaga, na mesma transação do INSERT; SKIP LOCKED faz o concorrente cair em PLAN_REQUIRED.
      // A vaga do CNPJ informado (tax_id = NULL nunca casa); o taxId já vem normalizado por companies.schemas, como em company_plans.tax_id.
      const [slot] = await tx.execute<{ id: string }>(sql`UPDATE company_plans SET company_id = ${created.id}, version = version + 1, updated_at = now()
        WHERE id = (SELECT id FROM company_plans WHERE account_id = ${accountId} AND company_id IS NULL AND state = 'ACTIVE' AND now() < access_until
                    AND tax_id = ${input.taxId ?? null} ORDER BY created_at FOR UPDATE SKIP LOCKED LIMIT 1)
        RETURNING id`);
      if (!slot && !billingEnabled()) {
        // Spec Planos 16 (E18): com a cobrança desligada, a empresa nasce Liberada em pré-cobrança e é cobrada na ativação (Plan 8.4, Passo 2b).
        if (!input.taxId) throw new TaxIdRequiredException(); // billing_end_exemption recusa plano sem CNPJ
        let preBillingPlanId: string;
        try {
          const [plan] = await tx.execute<{ id: string }>(sql`INSERT INTO company_plans (account_id, company_id, tax_id, state, exempt_reason, created_by_user_id)
            VALUES (${accountId}, ${created.id}, ${input.taxId}, 'EXEMPT', ${PRE_BILLING_REASON}, ${userId}) RETURNING id`);
          preBillingPlanId = plan.id;
        } catch (error) {
          if (violatedConstraint(error) === 'company_plans_tax_id_current_uq') throw new TaxIdInUseException();
          throw error;
        }
        await tx.execute(sql`INSERT INTO billing_plan_events (plan_id, event_type, actor, actor_user_id, data)
          VALUES (${preBillingPlanId}, 'PRE_BILLING_EXEMPT', 'USER', ${userId}, ${JSON.stringify({ companyId: created.id })}::jsonb)`);
      } else if (!slot) {
        // Vaga livre de outro documento? Leitura sem trava: travar (ou pular) aqui poderia esconder a vaga que um concorrente ainda segura.
        const [other] = await tx.execute(sql`SELECT 1 FROM company_plans WHERE account_id = ${accountId} AND company_id IS NULL AND state = 'ACTIVE'
          AND now() < access_until LIMIT 1`);
        throw other ? new PlanTaxIdMismatchException() : new PlanRequiredException();
      } else {
        await tx.execute(sql`INSERT INTO billing_plan_events (plan_id, event_type, actor, actor_user_id, data)
          VALUES (${slot.id}, 'SLOT_CONSUMED', 'USER', ${userId}, ${JSON.stringify({ companyId: created.id })}::jsonb)`);
      }
      await tx.insert(companyUsers).values({ companyId: created.id, userId, role: 'OWNER' });
      return created;
    }));
    return { ...company, roleLabel: 'OWNER' as const, accountOwner: true, permissions: [...ALL_PERMISSIONS], role: 'OWNER' as const, access: 'OPERATIONAL' as const };
  }

  async update(companyId: string, userId: string, input: z.output<typeof updateCompanySchema>) {
    const current = await this.get(companyId, userId);
    this.validateTaxId(input.taxId === undefined ? current.taxId : input.taxId);
    const nextSimplesOption = input.simplesNationalOption === undefined ? current.simplesNationalOption : input.simplesNationalOption;
    this.validateTaxRegime(nextSimplesOption, input.simplesIbsCbsRegime === undefined ? current.simplesIbsCbsRegime : input.simplesIbsCbsRegime);
    const { after, membership } = await this.database.db.transaction((tx) => this.updateInTx(tx, companyId, userId, input, 'PATCH /companies/current'));
    return { ...after, ...presentMembership(membership) };
  }

  /**
   * Lock da empresa, permissão company.edit e gravação na transação recebida (site e Nero, Spec Nero XMLs D6).
   * `before` é a linha lida sob o lock; os regimes fixos seguem o enquadramento resultante.
   */
  async updateInTx(tx: CompanyTx, companyId: string, userId: string, input: z.output<typeof updateCompanySchema>, entry: string) {
    await tx.execute(sql`SELECT id FROM companies WHERE id = ${companyId} FOR UPDATE`);
    const membership = await requireMembershipPermission(tx, userId, companyId, 'company.edit', entry, 'write');
    const [before] = await tx.select().from(companies).where(eq(companies.id, companyId)).limit(1);
    if (!before) throw new NotFoundException('Empresa não encontrada');
    const nextTaxId = input.taxId === undefined ? before.taxId : input.taxId;
    const nextCountryCode = input.countryCode ?? before.countryCode;
    if (nextTaxId !== before.taxId) {
      // RN-07: o CNPJ de empresa com plano só muda pelo suporte; a legada sem CNPJ preenche uma vez, se ele estiver livre.
      const [plan] = await tx.execute<{ id: string; tax_id: string | null }>(sql`SELECT id, tax_id FROM company_plans
        WHERE company_id = ${companyId} AND state IN ('PENDING','ACTIVE','EXEMPT') FOR UPDATE`);
      if (plan) {
        if (before.taxId !== null || plan.tax_id !== null || nextTaxId === null) throw new TaxIdLockedException();
        try {
          await tx.execute(sql`UPDATE company_plans SET tax_id = ${nextTaxId}, version = version + 1, updated_at = now() WHERE id = ${plan.id}`);
        } catch (error) {
          if (violatedConstraint(error) === 'company_plans_tax_id_current_uq') throw new TaxIdInUseException();
          throw error;
        }
      }
    }
    if (nextTaxId !== before.taxId || nextCountryCode !== before.countryCode) {
      const [certificate] = await tx.select({ id: companyFiscalCertificates.id }).from(companyFiscalCertificates)
        .where(and(eq(companyFiscalCertificates.companyId, companyId), eq(companyFiscalCertificates.status, 'ACTIVE'))).limit(1);
      if (certificate) throw new ConflictException('Desative o certificado antes de alterar o CNPJ ou o país da empresa.');
    }
    const nextSimplesOption = input.simplesNationalOption === undefined ? before.simplesNationalOption : input.simplesNationalOption;
    const [after] = await tx.update(companies).set({ ...withoutSimplesTotalTax(input), ...fixedTaxRegimes(nextSimplesOption), ...fatorRAnnexFor(nextSimplesOption), kind: COMPANY_KIND, caepfCode: null, updatedAt: new Date() })
      .where(and(eq(companies.id, companyId), eq(companies.status, 'ACTIVE'))).returning();
    if (!after) throw new NotFoundException('Empresa não encontrada');
    return { before, after, membership };
  }

  private validateTaxId(taxId: string | null | undefined) {
    if (taxId && !isValidCnpj(taxId)) throw new BadRequestException('CNPJ inválido');
  }

  private validateTaxRegime(option: string | null | undefined, ibsCbsRegime: string | null | undefined) {
    if (ibsCbsRegime && option !== '3' && option !== '4') throw new BadRequestException('A apuração pelo Simples exige enquadramento de microempresa/empresa de pequeno porte ou opção pendente.');
  }
}
