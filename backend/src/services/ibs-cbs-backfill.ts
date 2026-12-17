import type { Sql } from 'postgres';
import { uniqueCombination } from '../fiscal/ibs-cbs-tables.js';

/** Spec §6.4: preenche com AUTO só serviços sem par e com combinação única. Saída sem nomes nem dados pessoais. */
export async function backfillIbsCbs(sql: Sql, { apply }: { apply: boolean }) {
  return sql.begin(async tx => {
    // A simulação só lê: o lock de linha vale apenas ao gravar.
    const lock = apply ? tx`for update` : tx``;
    const rows = await tx<{ id: string; company_id: string; national_tax_code: string | null; nbs_code: string | null }[]>`
      select id, company_id, national_tax_code, nbs_code from services where operation_indicator_code is null ${lock}`;
    const byCompany = new Map<string, { companyId: string; filled: number; pending: number }>();
    for (const row of rows) {
      const stats = byCompany.get(row.company_id) ?? { companyId: row.company_id, filled: 0, pending: 0 };
      byCompany.set(row.company_id, stats);
      const unique = row.national_tax_code && row.nbs_code ? uniqueCombination(row.national_tax_code, row.nbs_code) : null;
      if (!unique) { stats.pending++; continue; }
      stats.filled++;
      if (apply) await tx`update services set operation_indicator_code = ${unique.operationIndicatorCode}, ibs_cbs_class_code = ${unique.classCode},
        ibs_cbs_source = 'AUTO', updated_at = now() where id = ${row.id} and operation_indicator_code is null`;
    }
    const list = [...byCompany.values()];
    return { filled: list.reduce((n, c) => n + c.filled, 0), pending: list.reduce((n, c) => n + c.pending, 0), byCompany: list };
  });
}
