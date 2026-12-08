import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { CompaniesService } from '../src/companies/companies.service.js';
import { updateCompanySchema } from '../src/companies/companies.schemas.js';
import type { DatabaseService } from '../src/database/database.module.js';
import { createIsolatedDatabase, createWorld, type World } from './nfse-fixtures.js';

let env: Awaited<ReturnType<typeof createIsolatedDatabase>>;
let world: World;
let service: CompaniesService;
beforeAll(async () => {
  env = await createIsolatedDatabase('company_accounting');
  world = await createWorld(env.db, 'PRODUCTION');
  service = new CompaniesService({ db: env.db } as unknown as DatabaseService, undefined as never);
});
afterAll(async () => { await env?.drop(); });

describe('E-mail da contabilidade', () => {
  it('salva, preserva quando ausente e limpa com null', async () => {
    await service.update(world.company, world.owner, updateCompanySchema.parse({ accountingEmail: 'contador@escritorio.com.br' }));
    await service.update(world.company, world.owner, updateCompanySchema.parse({ phone: '(21) 99999-0000' }));
    expect((await service.get(world.company, world.owner)).accountingEmail).toBe('contador@escritorio.com.br');
    await service.update(world.company, world.owner, updateCompanySchema.parse({ accountingEmail: null }));
    expect((await service.get(world.company, world.owner)).accountingEmail).toBeNull();
  });
  it('recusa e-mail inválido', () => {
    expect(updateCompanySchema.safeParse({ accountingEmail: 'contador' }).success).toBe(false);
  });
});
