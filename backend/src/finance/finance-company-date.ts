import { companies } from '@gestaonf/database/schema';
import { eq } from 'drizzle-orm';
import type { DatabaseService } from '../database/database.module.js';

export async function companyToday(db: Pick<DatabaseService['db'], 'select'>, companyId: string): Promise<string> {
  const [company] = await db.select({ timezone: companies.timezone }).from(companies)
    .where(eq(companies.id, companyId)).limit(1);
  return new Intl.DateTimeFormat('sv-SE', { timeZone: company?.timezone ?? 'America/Sao_Paulo', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
}
