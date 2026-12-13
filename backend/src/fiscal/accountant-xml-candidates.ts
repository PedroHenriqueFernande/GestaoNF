// backend/src/fiscal/accountant-xml-candidates.ts
import { Inject, Injectable } from '@nestjs/common';
import { sql } from 'drizzle-orm';
import { companyOperational } from '../accounts/account-policy.js';
import { SystemDatabaseService } from '../database/system-database.service.js';

export type AccountantXmlCandidate = { companyId: string; ownerUserId: string; period: string; localDay: number };

/**
 * Varredura do envio automático ao contador (Spec RLS 01, R25 e R29; exceção 2 da Spec 05). Atravessa empresas,
 * por isso roda no pool system (allowlist do F2). Devolve só as chaves; cada empresa é processada no pool app, no contexto de job dela.
 */
@Injectable()
export class AccountantXmlCandidates {
  constructor(@Inject(SystemDatabaseService) private readonly system: SystemDatabaseService) {}

  async due(now: Date): Promise<AccountantXmlCandidate[]> {
    const at = now.toISOString();
    const local = sql`(${at}::timestamptz at time zone c.timezone)`;
    return [...await this.system.db.execute<AccountantXmlCandidate>(sql`select c.id as "companyId", a.owner_user_id as "ownerUserId",
        to_char(date_trunc('month', ${local}) - interval '1 month', 'YYYY-MM-DD') as "period", extract(day from ${local})::int as "localDay"
      from companies c join accounts a on a.id = c.account_id
      where c.accounting_email is not null and ${companyOperational(sql`c.id`)}
        and not exists (select 1 from company_settings s where s.company_id = c.id and not s.accountant_xml_auto_send)
        and extract(day from ${local}) between 1 and 5 and extract(hour from ${local}) >= 6
        and not exists (select 1 from accountant_xml_deliveries d where d.company_id = c.id and d.trigger = 'AUTOMATIC'
          and d.period = (date_trunc('month', ${local}) - interval '1 month')::date)
      order by c.id`)];
  }
}
