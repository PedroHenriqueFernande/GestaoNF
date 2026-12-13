// backend/tests/rls/pilot-seed.ts
import * as s from '@gestaonf/database/schema';
import { seedCompany, type TestDb } from '../helpers/crm-test-env.js';
import { seedExemptPlan } from '../helpers/billing-seed.js';

export type PilotCompany = Awaited<ReturnType<typeof seedCompany>> & { customerId: string; serviceId: string };

/** Uma linha em cada tabela do piloto, na empresa dada. Usa o administrador (sem RLS). */
async function seedPilotCompany(db: TestDb, tradeName: string): Promise<PilotCompany> {
  const company = await seedCompany(db, tradeName);
  const [customer] = await db.insert(s.customers).values({ companyId: company.companyId, kind: 'PJ', taxId: '11222333000181', name: `Cliente ${tradeName}` }).returning();
  const [service] = await db.insert(s.services).values({ companyId: company.companyId, name: `Serviço ${tradeName}` }).returning();
  await db.insert(s.serviceMunicipalTaxCodes).values({ companyId: company.companyId, serviceId: service.id, municipalityIbgeCode: '3550308', municipalTaxCode: '101' });
  return { ...company, customerId: customer.id, serviceId: service.id };
}

/** Segunda empresa da conta de `company`, com o mesmo titular, um cliente e um serviço: base dos overviews. */
export async function seedSiblingCompany(db: TestDb, company: PilotCompany, tradeName = 'Empresa A2') {
  const [sibling] = await db.insert(s.companies).values({ accountId: company.accountId, tradeName }).returning();
  await db.insert(s.companyUsers).values({ companyId: sibling.id, userId: company.ownerId, role: 'OWNER' });
  await seedExemptPlan(db, { accountId: company.accountId, companyId: sibling.id, ownerId: company.ownerId });
  await db.insert(s.customers).values({ companyId: sibling.id, name: `Cliente ${tradeName}` });
  await db.insert(s.services).values({ companyId: sibling.id, name: `Serviço ${tradeName}` });
  return sibling.id;
}

/** Duas empresas de contas diferentes, cada uma com uma linha em cada tabela do piloto. */
export async function seedPilot(db: TestDb) {
  return { a: await seedPilotCompany(db, 'Empresa A'), b: await seedPilotCompany(db, 'Empresa B') };
}
