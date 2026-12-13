import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import { eq } from 'drizzle-orm';
import * as s from '@gestaonf/database/schema';
import { resolveMemberships } from '../src/permissions/permission-resolver.js';
import { UsersModule } from '../src/users/users.module.js';
import { appDatabaseOf, createHttpApp, createTestDatabase, seedCompany, seedMember } from './helpers/crm-test-env.js';
import { issueTokensAtCurrentVersion } from './helpers/auth-test-kit.js';

const formKeys = ['forms.access', 'forms.create', 'forms.edit', 'forms.delete'] as const;
const ownerLabelPermissions = ['reports.access', 'crm.access', 'customers.access'] as const;
const previousUpdate = new Date('2001-01-01T00:00:00Z');
// O journal inicia em 0. A migration 0053 vem depois de 53 entradas.
const migrationsBeforeGuards = 53;

let env: Awaited<ReturnType<typeof createTestDatabase>>;
let seed: Awaited<ReturnType<typeof seedCompany>>;
let managerWithCrm: string;
let managerWithoutCrm: string;
let collaborator: string;
let nonOwnerWithOwnerLabel: string;
let ownerLabelWithoutGrant: string;
let invitationBeforeFix: typeof s.userInvitations.$inferSelect;
let membersBeforeFix: Map<string, typeof s.accountMembers.$inferSelect>;

type ListedMember = {
  id: string;
  version: string;
  roleLabel: string;
  permissions: string[];
  companies: { companyId: string; status: string }[];
};

async function accountMember(userId: string) {
  const [member] = await env.db.select().from(s.accountMembers).where(eq(s.accountMembers.userId, userId));
  return member;
}

function formRow(companyId: string, slug: string) {
  return {
    companyId,
    name: 'Campanha',
    slug,
    fields: [],
    commandNamespace: 'teste',
    idempotencyKey: randomUUID(),
    requestHash: 'a'.repeat(64),
  };
}

beforeAll(async () => {
  env = await createTestDatabase('forms_schema');
  await env.migrate(migrationsBeforeGuards);
  seed = await seedCompany(env.db);
  managerWithCrm = await seedMember(env.db, seed, 'MANAGER', ['crm.access']);
  await env.db.update(s.companyUsers).set({ role: 'ADMIN' }).where(eq(s.companyUsers.userId, managerWithCrm));
  managerWithoutCrm = await seedMember(env.db, seed, 'MANAGER', []);
  collaborator = await seedMember(env.db, seed, 'COLLABORATOR', ['crm.access']);
  nonOwnerWithOwnerLabel = await seedMember(env.db, seed, 'COLLABORATOR', [...ownerLabelPermissions]);
  await env.db.update(s.accountMembers).set({ roleLabel: 'OWNER' }).where(eq(s.accountMembers.userId, nonOwnerWithOwnerLabel));
  await env.db.insert(s.accountMembers).values({
    accountId: seed.accountId, userId: seed.ownerId, roleLabel: 'MANAGER', permissions: ['company.access'],
  });
  [invitationBeforeFix] = await env.db.insert(s.userInvitations).values({
    accountId: seed.accountId,
    invitedName: 'Pessoa convidada',
    emailNormalized: 'convidado@example.test',
    createdByUserId: seed.ownerId,
    tokenHash: 'b'.repeat(64),
    expiresAt: new Date('2099-01-01T00:00:00Z'),
    roleLabel: 'OWNER',
    permissions: ['crm.access', ...formKeys],
  }).returning();

  await env.migrate(1);
  ownerLabelWithoutGrant = await seedMember(env.db, seed, 'COLLABORATOR', ['crm.access']);
  await env.db.update(s.accountMembers).set({ roleLabel: 'OWNER' }).where(eq(s.accountMembers.userId, ownerLabelWithoutGrant));
  const members = await env.db.update(s.accountMembers).set({ updatedAt: previousUpdate })
    .where(eq(s.accountMembers.accountId, seed.accountId)).returning();
  membersBeforeFix = new Map(members.map((member) => [member.userId, member]));
  await env.migrate(1);
});

afterAll(async () => {
  await env?.drop();
});

describe('backfill de permissões', () => {
  it('conserva as chaves dos gestores com e sem CRM e preserva o colaborador', async () => {
    expect(await accountMember(managerWithCrm)).toMatchObject({ permissions: ['crm.access', ...formKeys], version: 2 });
    expect(await accountMember(managerWithoutCrm)).toMatchObject({ permissions: [...formKeys], version: 2 });
    expect(await accountMember(collaborator)).toMatchObject({ permissions: ['crm.access'], version: 1 });
    for (const userId of [managerWithCrm, managerWithoutCrm, collaborator, ownerLabelWithoutGrant]) {
      expect(await accountMember(userId)).toEqual(membersBeforeFix.get(userId));
    }
  });

  it('retira apenas as chaves de Formulários do OWNER por rótulo e do titular rotulado MANAGER', async () => {
    expect(membersBeforeFix.get(nonOwnerWithOwnerLabel)).toMatchObject({ permissions: [...ownerLabelPermissions, ...formKeys], version: 2 });
    expect(membersBeforeFix.get(seed.ownerId)).toMatchObject({ permissions: ['company.access', ...formKeys], version: 2 });
    const labeledOwner = await accountMember(nonOwnerWithOwnerLabel);
    const actualOwner = await accountMember(seed.ownerId);
    expect(labeledOwner).toMatchObject({ permissions: [...ownerLabelPermissions], version: 3 });
    expect(actualOwner).toMatchObject({ permissions: ['company.access'], version: 3 });
    expect(labeledOwner.updatedAt.getTime()).toBeGreaterThan(previousUpdate.getTime());
    expect(actualOwner.updatedAt.getTime()).toBeGreaterThan(previousUpdate.getTime());
  });

  it('preserva permissões, versão e data do convite pendente', async () => {
    const [invitation] = await env.db.select().from(s.userInvitations).where(eq(s.userInvitations.id, invitationBeforeFix.id));
    expect(invitation).toEqual(invitationBeforeFix);
  });
});

describe('integridade de crm_forms', () => {
  it('reserva o slug globalmente, inclusive depois da exclusão lógica', async () => {
    const other = await seedCompany(env.db, 'Outra empresa');
    const [form] = await env.db.insert(s.crmForms).values(formRow(seed.companyId, 'orcamento')).returning();
    const duplicate = formRow(other.companyId, 'orcamento');
    await expect(env.db.insert(s.crmForms).values(duplicate)).rejects.toMatchObject({ cause: { code: '23505' } });

    await env.db.update(s.crmForms).set({ deletedAt: new Date(), deletedByUserId: seed.ownerId }).where(eq(s.crmForms.id, form.id));
    await expect(env.db.insert(s.crmForms).values(duplicate)).rejects.toMatchObject({ cause: { code: '23505' } });
  });

  it('recusa alteração do slug pelo trigger', async () => {
    const [form] = await env.db.insert(s.crmForms).values(formRow(seed.companyId, 'imutavel')).returning();
    await expect(env.db.update(s.crmForms).set({ slug: 'novo-slug' }).where(eq(s.crmForms.id, form.id)))
      .rejects.toMatchObject({ cause: { code: '23514' } });
  });

  it('recusa alteração de formulário excluído pelo trigger', async () => {
    const [form] = await env.db.insert(s.crmForms).values(formRow(seed.companyId, 'excluido')).returning();
    await env.db.update(s.crmForms).set({ deletedAt: new Date(), deletedByUserId: seed.ownerId }).where(eq(s.crmForms.id, form.id));
    await expect(env.db.update(s.crmForms).set({ name: 'Outro nome' }).where(eq(s.crmForms.id, form.id)))
      .rejects.toMatchObject({ cause: { code: '23514' } });
  });

  it('recusa slug fora do padrão pelo CHECK', async () => {
    await expect(env.db.insert(s.crmForms).values(formRow(seed.companyId, 'Ab')))
      .rejects.toMatchObject({ cause: { code: '23514', constraint_name: 'crm_forms_slug_chk' } });
  });
});

// O resolvedor usa o DEFINER da 0083 e a API usa auth_version (0077): estes casos exigem o schema atual,
// então ficam depois dos casos que dependem do estado da 0055 (backfill e integridade) e migram sozinhos.
describe('com o schema atual', () => {
  beforeAll(async () => {
    await env.migrate();
  });

  it('mantém acesso total para o titular e resolve o OWNER por rótulo pelas chaves configuradas', async () => {
    const app = appDatabaseOf(env.db).db;
    const [actualOwner] = await resolveMemberships(app, seed.ownerId, [seed.companyId]);
    const [labeledOwner] = await resolveMemberships(app, nonOwnerWithOwnerLabel, [seed.companyId]);
    expect(actualOwner).toMatchObject({ roleLabel: 'OWNER', actor: { accountOwner: true } });
    expect([...actualOwner.actor.permissions]).toEqual(expect.arrayContaining([...formKeys]));
    expect(labeledOwner).toMatchObject({ roleLabel: 'OWNER', actor: { accountOwner: false } });
    expect([...labeledOwner.actor.permissions]).toEqual([...ownerLabelPermissions]);
  });

  it('salva pela API as permissões de Formulários lidas de um gestor sem CRM', async () => {
    vi.stubEnv('JWT_SECRET', 'crm-forms-isolated-test-secret-with-32-characters');
    const app = await createHttpApp(env.db, UsersModule, undefined, { asAdmin: true });
    try {
      const { accessToken } = await issueTokensAtCurrentVersion(app, seed.ownerId);
      const headers = { authorization: `Bearer ${accessToken}` };
      const url = `/accounts/${seed.accountId}/users`;
      const list = await app.inject({ method: 'GET', url, headers });
      expect(list.statusCode).toBe(200);
      const manager = list.json<{ items: ListedMember[] }>().items.find((item) => item.id === managerWithoutCrm);
      if (!manager) throw new Error('Gestor sem CRM não encontrado na listagem');
      expect(manager.permissions).toEqual([...formKeys]);

      const update = await app.inject({
        method: 'PUT',
        url: `${url}/${manager.id}/access`,
        headers: { ...headers, 'idempotency-key': randomUUID() },
        payload: {
          version: manager.version,
          roleLabel: manager.roleLabel,
          companyIds: manager.companies.filter((company) => company.status === 'ACTIVE').map((company) => company.companyId),
          permissions: manager.permissions,
        },
      });
      expect(update.statusCode).toBe(200);
      expect(await accountMember(managerWithoutCrm)).toMatchObject({ permissions: [...formKeys], version: 3 });
    } finally {
      vi.unstubAllEnvs();
      await app.close();
    }
  });
});
