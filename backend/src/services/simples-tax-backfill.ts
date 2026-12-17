import type { Sql } from 'postgres';

const DEFAULT_REVISION_NOTE = 'Criado automaticamente com a alíquota do Simples que estava no cadastro da empresa.';

export type SimplesTaxCounts = { revisionsFilled: number; profilesCreated: number; itemsMarked: number };
export type SimplesTaxBackfillResult = SimplesTaxCounts & { byCompany: Array<{ companyId: string } & SimplesTaxCounts> };

/** Lançada dentro da transação para desfazê-la na simulação, carregando as mesmas contagens da gravação. */
class SimulationRollback extends Error {
  constructor(readonly result: SimplesTaxBackfillResult) { super('simulação'); }
}

/**
 * Spec Anexo IV D9: a Alíquota do Simples sai do cadastro da empresa e passa a morar só no controle tributário.
 * Para empresas ME/EPP (opção 3) que ainda têm a alíquota na empresa: (1) copia-a para as revisões de controle sem alíquota,
 * (2) cria o controle "Padrão" quando não há padrão ativo de empresa inteira e (3) grava a reserva legada nos itens anteriores
 * ao corte cujo tax_snapshot não tem a alíquota. Não toca em tax_snapshot nem em companies. A saída só tem ids e contagens.
 */
export async function backfillSimplesTax(sql: Sql, { apply, itemsBefore }: { apply: boolean; itemsBefore: Date }): Promise<SimplesTaxBackfillResult> {
  try {
    const result = await sql.begin(async tx => {
      const byCompany = new Map<string, { companyId: string } & SimplesTaxCounts>();
      const bump = (rows: ReadonlyArray<{ company_id: string }>, key: keyof SimplesTaxCounts) => {
        for (const row of rows) {
          const stats = byCompany.get(row.company_id) ?? { companyId: row.company_id, revisionsFilled: 0, profilesCreated: 0, itemsMarked: 0 };
          byCompany.set(row.company_id, stats);
          stats[key]++;
        }
      };
      // Passo 1: revisões de qualquer controle (ativo ou não, vigente ou futura) sem alíquota.
      bump(await tx<{ company_id: string }[]>`
        update nfse_tax_profile_revisions r set simples_total_tax_percent = c.simples_total_tax_percent
        from companies c
        where c.id = r.company_id and c.simples_national_option = '3' and c.simples_total_tax_percent is not null and r.simples_total_tax_percent is null
        returning r.company_id`, 'revisionsFilled');
      // Passo 2: controle "Padrão" de empresa inteira quando não houver um padrão ativo (nfse_tax_profiles_default_company_uq é a segunda barreira).
      bump(await tx<{ company_id: string }[]>`
        with created as (
          insert into nfse_tax_profiles (company_id, name, scope, is_default, status, created_by_user_id)
          select c.id, 'Padrão', 'COMPANY', true, 'ACTIVE', a.owner_user_id
          from companies c join accounts a on a.id = c.account_id
          where c.simples_national_option = '3' and c.simples_total_tax_percent is not null
            and not exists (select 1 from nfse_tax_profiles p where p.company_id = c.id and p.scope = 'COMPANY' and p.is_default and p.status = 'ACTIVE')
          returning id, company_id, created_by_user_id
        )
        insert into nfse_tax_profile_revisions (company_id, profile_id, revision, effective_from, simples_total_tax_percent, notes, created_by_user_id)
        select created.company_id, created.id, 1, date '2000-01-01', c.simples_total_tax_percent, ${DEFAULT_REVISION_NOTE}, created.created_by_user_id
        from created join companies c on c.id = created.company_id
        returning company_id`, 'profilesCreated');
      // Passo 3: reserva legada nos itens antigos sem a alíquota congelada.
      bump(await tx<{ company_id: string }[]>`
        update sale_items i set legacy_simples_total_tax_percent = c.simples_total_tax_percent
        from companies c
        where c.id = i.company_id and c.simples_national_option = '3' and c.simples_total_tax_percent is not null
          and i.legacy_simples_total_tax_percent is null and i.created_at < ${itemsBefore}
          and (i.tax_snapshot is null or i.tax_snapshot->>'simplesTotalTaxPercent' is null)
        returning i.company_id`, 'itemsMarked');
      const list = [...byCompany.values()];
      const summary: SimplesTaxBackfillResult = {
        revisionsFilled: list.reduce((n, c) => n + c.revisionsFilled, 0),
        profilesCreated: list.reduce((n, c) => n + c.profilesCreated, 0),
        itemsMarked: list.reduce((n, c) => n + c.itemsMarked, 0),
        byCompany: list,
      };
      if (!apply) throw new SimulationRollback(summary);
      return summary;
    });
    return result;
  } catch (error) {
    if (error instanceof SimulationRollback) return error.result;
    throw error;
  }
}
