import { ForbiddenException } from '@nestjs/common';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { CompaniesService } from '../src/companies/companies.service.js';
import { accountingEmailSchema, updateCompanySchema } from '../src/companies/companies.schemas.js';
import type { DatabaseService } from '../src/database/database.module.js';
import { adminContextDatabaseOf, seedMember } from './helpers/crm-test-env.js';
import { createIsolatedDatabase, createWorld, type World } from './nfse-fixtures.js';

let env: Awaited<ReturnType<typeof createIsolatedDatabase>>;
let world: World;
let service: CompaniesService;
beforeAll(async () => {
  env = await createIsolatedDatabase('company_accounting');
  world = await createWorld(env.db, 'PRODUCTION');
  service = new CompaniesService(adminContextDatabaseOf(env.db), undefined as never);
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

describe('updateInTx (Spec Nero XMLs D6)', () => {
  it('devolve o antes e o depois e só grava quando a transação confirma', async () => {
    await service.update(world.company, world.owner, updateCompanySchema.parse({ accountingEmail: 'antes@escritorio.com.br' }));
    const rollback = new Error('ensaio');
    await expect(env.db.transaction(async (tx) => {
      const result = await service.updateInTx(tx, world.company, world.owner, { accountingEmail: 'depois@escritorio.com.br' }, 'tool:teste');
      expect(result.before.accountingEmail).toBe('antes@escritorio.com.br');
      expect(result.after.accountingEmail).toBe('depois@escritorio.com.br');
      throw rollback;
    })).rejects.toBe(rollback);
    expect((await service.get(world.company, world.owner)).accountingEmail).toBe('antes@escritorio.com.br');
  });

  it('exige company.edit dentro da transação', async () => {
    await service.update(world.company, world.owner, updateCompanySchema.parse({ accountingEmail: 'antes@escritorio.com.br' }));
    const member = await seedMember(env.db, { accountId: world.actor.accountId, companyId: world.company }, 'COLLABORATOR', ['company.access']);
    await expect(env.db.transaction((tx) => service.updateInTx(tx, world.company, member, { accountingEmail: 'x@escritorio.com.br' }, 'tool:teste'))).rejects.toBeInstanceOf(ForbiddenException);
    expect((await service.get(world.company, world.owner)).accountingEmail).toBe('antes@escritorio.com.br');
  });

  it('accountingEmailSchema é a validação do cadastro', () => {
    expect(accountingEmailSchema.safeParse('contador@escritorio.com.br').success).toBe(true);
    expect(accountingEmailSchema.safeParse('contador').success).toBe(false);
    expect(accountingEmailSchema.safeParse(`${'a'.repeat(250)}@x.com`).success).toBe(false);
  });
});
