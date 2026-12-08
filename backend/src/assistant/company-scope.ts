// backend/src/assistant/company-scope.ts
import { Logger } from '@nestjs/common';
import { loadExecutionContext, type ExecutionContext } from './execution-context.js';

/** Empresa elegível do vínculo. `taxId` só serve para desempatar rótulos e nunca vai ao modelo. */
export type CompanyOption = { companyId: string; companyLinkId: string; tradeName: string; taxId: string | null };

export const ALL_COMPANIES = 'TODAS';
export const MAX_COMPANIES_PER_TURN = 5;
export type LabeledCompany = CompanyOption & { label: string };
export type ContextBase = Omit<ExecutionContext, 'actor' | 'timezone' | 'today' | 'companyId' | 'companyLinkId' | 'companyName'>;
type Db = Parameters<typeof loadExecutionContext>[0];

const normalize = (name: string) => name.trim().normalize('NFD').replace(/\p{Diacritic}/gu, '').toLowerCase();
const RESERVED = normalize(ALL_COMPANIES);

/** Rótulo único e estável por empresa (Spec D2). Nome repetido leva sufixo em todas as ocorrências. */
export function companyLabels(companies: readonly CompanyOption[]): LabeledCompany[] {
  const groups = new Map<string, CompanyOption[]>();
  for (const company of companies) {
    const key = normalize(company.tradeName);
    groups.set(key, [...(groups.get(key) ?? []), company]);
  }
  const labeled: LabeledCompany[] = [];
  for (const [key, group] of groups) {
    if (group.length === 1) {
      const [company] = group;
      const name = company.tradeName.trim();
      labeled.push({ ...company, label: key === RESERVED ? `${name} (empresa)` : name });
      continue;
    }
    const sorted = [...group].sort((a, b) => a.companyId.localeCompare(b.companyId));
    const tails = sorted.map((company) => (company.taxId ?? '').replace(/\D/g, '').slice(-4));
    const byTail = tails.every((tail) => tail.length === 4) && new Set(tails).size === tails.length;
    sorted.forEach((company, index) => labeled.push({
      ...company, label: `${company.tradeName.trim()} (${byTail ? `CNPJ final ${tails[index]}` : index + 1})`,
    }));
  }
  // Garantia final do enum: nenhum rótulo repetido nem igual a TODAS (ex.: empresa já chamada "Alfa (1)").
  const seen = new Set<string>([RESERVED]);
  for (const company of labeled.sort((a, b) => a.companyId.localeCompare(b.companyId))) {
    let label = company.label;
    for (let n = 2; seen.has(normalize(label)); n++) label = `${company.label} ${n}`;
    seen.add(normalize(label));
    company.label = label;
  }
  return labeled.sort((a, b) => a.label.localeCompare(b.label, 'pt-BR') || a.companyId.localeCompare(b.companyId));
}

type Use = { companyId: string; kind: 'SINGLE' | 'ALL' };

/** Empresas elegíveis de um turno. O modelo só escolhe rótulos; o contexto de cada empresa é montado aqui (INV1). */
export class TurnScope {
  private readonly contexts = new Map<string, Promise<ExecutionContext | null>>();
  private readonly claimed = new Set<string>();
  private readonly uses: Use[] = [];

  private constructor(
    readonly companies: readonly LabeledCompany[],
    private readonly load: (company: LabeledCompany) => Promise<ExecutionContext | null>,
    private readonly focusLinkId: string | null,
  ) {}

  static create(db: Db, eligible: readonly CompanyOption[], base: ContextBase, focusLinkId: string | null) {
    const logger = new Logger(TurnScope.name);
    return new TurnScope(companyLabels(eligible), async (company) => {
      try {
        return await loadExecutionContext(db, { ...base, companyId: company.companyId, companyLinkId: company.companyLinkId, companyName: company.label });
      } catch (error) {
        logger.warn({ event: 'nero_company_context_failed', companyId: company.companyId, error: error instanceof Error ? error.name : 'unknown' });
        return null;
      }
    }, focusLinkId);
  }

  /** Uma empresa só, com o contexto já montado (testes, avaliações ao vivo). */
  static fromContext(ctx: ExecutionContext) {
    const company: LabeledCompany = { companyId: ctx.companyId, companyLinkId: ctx.companyLinkId, tradeName: ctx.companyName, taxId: null, label: ctx.companyName };
    return new TurnScope([company], async () => ctx, ctx.companyLinkId);
  }

  get multi() { return this.companies.length > 1; }
  /** Foco do turno: só vale se for uma das empresas elegíveis dele. É dica e nunca autoriza nada. */
  get focus() { return this.companies.find((company) => company.companyLinkId === this.focusLinkId) ?? null; }
  byLabel(value: unknown) { return typeof value === 'string' ? this.companies.find((company) => company.label === value) ?? null : null; }
  byCompanyId(companyId: string | null | undefined) { return this.companies.find((company) => company.companyId === companyId) ?? null; }

  context(company: LabeledCompany) {
    let pending = this.contexts.get(company.companyId);
    if (!pending) this.contexts.set(company.companyId, pending = this.load(company));
    return pending;
  }
  /** Contexto de ferramentas da própria conversa (`encerrar_assunto`): foco ou a primeira empresa. */
  conversationContext() { return this.context(this.focus ?? this.companies[0]); }

  /** Reserva a empresa no limite de 5 por turno (Spec D5). */
  claim(company: LabeledCompany) {
    if (this.claimed.has(company.companyId)) return true;
    if (this.claimed.size >= MAX_COMPANIES_PER_TURN) return false;
    this.claimed.add(company.companyId);
    return true;
  }
  markUsed(company: LabeledCompany, kind: Use['kind']) { this.uses.push({ companyId: company.companyId, kind }); }
  usedCompanies() { return [...new Set(this.uses.map((use) => use.companyId))].map((id) => this.byCompanyId(id)!); }
  /** Foco do próximo turno (Spec D6): a última empresa de uma chamada a uma empresa só. `TODAS` não conta. */
  nextFocus() {
    const last = [...this.uses].reverse().find((use) => use.kind === 'SINGLE');
    return last ? this.byCompanyId(last.companyId) : null;
  }
}
