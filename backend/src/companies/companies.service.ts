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
import { assertCompanyLimit } from '../permissions/company-limit.js';
import { presentMembership, requireMembershipPermission, resolveMemberships, runAsMember } from '../permissions/permission-resolver.js';
import { SPECIAL_TAX_REGIME, simplesTaxationRegimeFor } from '../fiscal/simples-regime.js';

/** O GestãoNF só atende pessoa jurídica: toda empresa é gravada como PJ, com CNPJ. */
const COMPANY_KIND = 'PJ';

type CompanyTx = Parameters<Parameters<DatabaseService['db']['transaction']>[0]>[0];

/** Regimes que o usuário não escolhe: sempre gravados conforme o enquadramento no Simples. */
function fixedTaxRegimes(simplesNationalOption: string | null | undefined) {
  return { simplesTaxationRegime: simplesTaxationRegimeFor(simplesNationalOption), specialTaxRegime: SPECIAL_TAX_REGIME };
}

@Injectable()
export class CompaniesService {
  constructor(@Inject(DatabaseService) private readonly database: DatabaseService, @Inject(AccountsService) private readonly accounts: AccountsService) {}

  async list(userId: string) {
    const memberships = await resolveMemberships(this.database.db, userId, 'all');
    if (!memberships.length) return [];
    // R10: a leitura roda com as empresas do resolvedor no contexto.
    const rows = await runAsMember(userId, memberships, () => this.database.db.select({ id: companies.id, tradeName: companies.tradeName, accountId: companies.accountId, logoId: companies.logoId })
      .from(companies).where(inArray(companies.id, memberships.map(m => m.actor.companyId))));
    const byId = new Map(rows.map(row => [row.id, row]));
    return memberships.flatMap(m => {
      const row = byId.get(m.actor.companyId);
      return row ? [{ ...row, ...presentMembership(m) }] : [];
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
    // R12, passo 1: usa a informada, escolhe uma disponível ou cria a padrão já ACTIVE (qualquer ambiente; idempotente), no contexto de usuário.
    const accountId = await this.database.db.transaction((tx) => this.accounts.companyAccount(tx, userId, input.tradeName, input.accountId));
    // Passo 2: contexto da contratação (origem R4d). Revalida o titular com trava; e aplica o limite (R21).
    const company = await runWithContext({ kind: 'user', userId, companyIds: [], accountIds: [accountId] }, () => this.database.db.transaction(async (tx) => {
      await this.accounts.owner(accountId, userId, tx, true, true);
      await assertCompanyLimit(tx, userId, 'create', [], 1);
      const [created] = await tx.insert(companies).values({ ...input, ...fixedTaxRegimes(input.simplesNationalOption), accountId, kind: COMPANY_KIND }).returning();
      await tx.insert(companyUsers).values({ companyId: created.id, userId, role: 'OWNER' });
      return created;
    }));
    return { ...company, roleLabel: 'OWNER' as const, accountOwner: true, permissions: [...ALL_PERMISSIONS], role: 'OWNER' as const };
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
    const membership = await requireMembershipPermission(tx, userId, companyId, 'company.edit', entry);
    const [before] = await tx.select().from(companies).where(eq(companies.id, companyId)).limit(1);
    if (!before) throw new NotFoundException('Empresa não encontrada');
    const nextTaxId = input.taxId === undefined ? before.taxId : input.taxId;
    const nextCountryCode = input.countryCode ?? before.countryCode;
    if (nextTaxId !== before.taxId || nextCountryCode !== before.countryCode) {
      const [certificate] = await tx.select({ id: companyFiscalCertificates.id }).from(companyFiscalCertificates)
        .where(and(eq(companyFiscalCertificates.companyId, companyId), eq(companyFiscalCertificates.status, 'ACTIVE'))).limit(1);
      if (certificate) throw new ConflictException('Desative o certificado antes de alterar o CNPJ ou o país da empresa.');
    }
    const nextSimplesOption = input.simplesNationalOption === undefined ? before.simplesNationalOption : input.simplesNationalOption;
    const [after] = await tx.update(companies).set({ ...input, ...fixedTaxRegimes(nextSimplesOption), kind: COMPANY_KIND, caepfCode: null, updatedAt: new Date() })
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
