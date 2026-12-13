import { withCallerContext, type InContext } from './rls/context-kit.js';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { randomUUID } from 'node:crypto';
import { and, eq, isNull, sql } from 'drizzle-orm';
import * as s from '@gestaonf/database/schema';
import { CrmModule } from '../src/crm/crm.module.js';
import { createEntrySchema, createLeadSchema } from '../src/crm/crm.schemas.js';
import { FormSubmissionService } from '../src/crm/form-submission.service.js';
import { createFormSchema, updateFormSchema } from '../src/crm/form.schemas.js';
import { FormsService } from '../src/crm/forms.service.js';
import { LeadCaptureService } from '../src/crm/lead-capture.service.js';
import { LeadsService } from '../src/crm/leads.service.js';
import { createHttpApp, createTestDatabase, seedCompany } from './helpers/crm-test-env.js';
import { issueTokensAtCurrentVersion } from './helpers/auth-test-kit.js';

const fixed = [
  { id: 'name', system: true, label: 'Nome' }, { id: 'phone', system: true, label: 'Telefone' }, { id: 'email', system: true, label: 'E-mail' },
];
const concurrentRequests = 8;
let env: Awaited<ReturnType<typeof createTestDatabase>>;
let app: NestFastifyApplication;
let seed: Awaited<ReturnType<typeof seedCompany>>;
let form: Awaited<ReturnType<FormsService['create']>>;
let consentVersion: string;
let forms: InContext<FormsService>;
let submissions: FormSubmissionService;
let capture: InContext<LeadCaptureService>;
let leads: InContext<LeadsService>;

const ctx = () => ({ userId: seed.ownerId, companyId: seed.companyId });
const entries = () => env.db.select().from(s.crmLeadEntries).where(eq(s.crmLeadEntries.formId, form.id));
const send = (index: number, key = randomUUID()) => submissions.submit(form.slug, {
  formVersion: form.version, consent: true, consentVersion, answers: { name: 'Lia', phone: '(11) 98888-1111', email: 'lia@example.test' },
}, key, `192.0.2.${index + 1}`);
const manual = () => capture.create(ctx(), createLeadSchema.parse({ lead: { name: 'Lia anterior', phone: '11988881111' } }), randomUUID());

beforeAll(async () => {
  env = await createTestDatabase('form_concurrency');
  await env.migrate();
  vi.stubEnv('JWT_SECRET', 'forms-concurrency-isolated-test-secret-with-32-characters');
  app = await createHttpApp(env.db, CrmModule);
  forms = withCallerContext(app.get(FormsService));
  submissions = app.get(FormSubmissionService);
  capture = withCallerContext(app.get(LeadCaptureService));
  leads = withCallerContext(app.get(LeadsService));
});
afterAll(async () => {
  try { await app?.close(); } finally { vi.unstubAllEnvs(); await env?.drop(); }
});

async function waitForFunnelBlock(holderPid: number, finished: () => boolean) {
  const deadline = AbortSignal.timeout(5_000);
  while (!deadline.aborted && !finished()) {
    const [row] = await env.db.execute<{ waiting: boolean }>(sql`
      select exists (
        select 1 from pg_locks where locktype = 'advisory' and not granted
        and ${holderPid} = any(pg_blocking_pids(pid))
      ) as waiting
    `);
    if (row.waiting) return;
  }
  throw new Error('O envio não aguardou a trava do funil antes do PATCH');
}
beforeEach(async () => {
  seed = await seedCompany(env.db);
  form = await forms.create(ctx(), createFormSchema.parse({ name: 'Campanha concorrente', fields: fixed }), randomUUID());
  const definition = await submissions.view(form.slug);
  if (definition.status !== 'ACTIVE') throw new Error('O formulário de teste deve estar ativo');
  consentVersion = definition.consentVersion;
});

describe('concorrência de captação de formulários', () => {
  it('envios simultâneos da mesma pessoa com chaves diferentes criam um contato e N cards', async () => {
    const results = await Promise.all(Array.from({ length: concurrentRequests }, (_, index) => send(index)));
    expect(results.filter(({ created }) => created)).toHaveLength(concurrentRequests);
    expect(await entries()).toHaveLength(concurrentRequests);
    const contacts = await env.db.select().from(s.crmContacts).where(eq(s.crmContacts.companyId, seed.companyId));
    expect(contacts).toHaveLength(1);
    expect(await env.db.select().from(s.crmOpportunities).where(eq(s.crmOpportunities.contactId, contacts[0].id))).toHaveLength(concurrentRequests);
  });

  it('envios simultâneos com a mesma chave criam uma entrada', async () => {
    const key = randomUUID();
    const results = await Promise.all(Array.from({ length: concurrentRequests }, (_, index) => send(index, key)));
    expect(results.filter(({ created }) => created)).toHaveLength(1);
    expect(await entries()).toHaveLength(1);
  });

  it('envio e arquivamento concorrentes preservam a regra de contato sem card aberto', async () => {
    const initial = await manual();
    await env.db.update(s.crmOpportunities).set({ archivedAt: new Date() }).where(eq(s.crmOpportunities.id, initial.opportunityId));
    const [contact] = await env.db.select().from(s.crmContacts).where(eq(s.crmContacts.id, initial.leadId));
    const [sent, archived] = await Promise.allSettled([send(0), leads.archive(ctx(), initial.leadId, contact.version)]);
    expect(sent).toMatchObject({ status: 'fulfilled', value: { created: true } });
    const [after] = await env.db.select().from(s.crmContacts).where(eq(s.crmContacts.id, initial.leadId));
    const open = await env.db.select().from(s.crmOpportunities).where(and(
      eq(s.crmOpportunities.contactId, initial.leadId), isNull(s.crmOpportunities.archivedAt),
    ));
    if (after.archivedAt) {
      expect(archived.status).toBe('fulfilled');
      expect(open).toHaveLength(0);
    } else {
      expect(archived).toMatchObject({ status: 'rejected', reason: { status: 409 } });
      expect(open).toHaveLength(1);
    }
    expect(await entries()).toHaveLength(1);
  });

  it('envio e desativação concorrentes aceitam a versão anterior ou recusam formulário inativo', async () => {
    const [sent, updated] = await Promise.allSettled([
      send(0), forms.update(ctx(), form.id, updateFormSchema.parse({ expectedVersion: 1, status: 'INACTIVE' })),
    ]);
    expect(updated.status).toBe('fulfilled');
    if (sent.status === 'rejected') {
      expect(sent.reason).toMatchObject({ response: { code: 'FORM_INACTIVE' } });
      expect(await entries()).toHaveLength(0);
    } else expect(await entries()).toHaveLength(1);
  });

  it('envio e exclusão concorrentes aceitam antes da exclusão ou devolvem 404', async () => {
    const [sent, removed] = await Promise.allSettled([send(0), forms.remove(ctx(), form.id, 1)]);
    expect(removed.status).toBe('fulfilled');
    if (sent.status === 'rejected') {
      expect(sent.reason).toMatchObject({ status: 404 });
      expect(await entries()).toHaveLength(0);
    } else expect(await entries()).toHaveLength(1);
  });

  it('envio e edição concorrentes preservam o snapshot anterior ou recusam com FORM_CHANGED', async () => {
    const [sent, updated] = await Promise.allSettled([
      send(0), forms.update(ctx(), form.id, updateFormSchema.parse({ expectedVersion: 1, fields: [{ ...fixed[0], label: 'Identificação' }, ...fixed.slice(1)] })),
    ]);
    expect(updated.status).toBe('fulfilled');
    if (sent.status === 'rejected') {
      expect(sent.reason).toMatchObject({ response: { code: 'FORM_CHANGED' } });
      expect(await entries()).toHaveLength(0);
    } else {
      expect(await entries()).toMatchObject([{ formResponse: { formVersion: 1, answers: [{ label: 'Nome' }, { label: 'Telefone' }, { label: 'E-mail' }] } }]);
    }
  });

  it('envio e nova entrada manual no mesmo contato terminam sem deadlock', async () => {
    const initial = await manual();
    const writes = Array.from({ length: concurrentRequests }, (_, index) => index % 2 === 0
      ? send(index)
      : capture.addEntry(ctx(), initial.leadId, createEntrySchema.parse({}), randomUUID()));
    await Promise.all(writes);
    expect(await entries()).toHaveLength(concurrentRequests / 2);
  });

  it.each([
    { identifier: 'ambos os identificadores', patch: { phone: '(21) 97777-2222', email: 'novo@example.test' }, reuse: false },
    { identifier: 'apenas o telefone', patch: { phone: '(21) 97777-2222' }, reuse: true },
    { identifier: 'apenas o e-mail', patch: { email: 'novo@example.test' }, reuse: true },
  ])('revalida o candidato quando um PATCH concorrente altera $identifier', async ({ patch, reuse }) => {
    const initial = await capture.create(ctx(), createLeadSchema.parse({
      lead: { name: 'Lia anterior', email: 'lia@example.test', phone: '11988881111' },
    }), randomUUID());
    const { accessToken } = await issueTokensAtCurrentVersion(app, seed.ownerId);
    const connection = await env.client.reserve();
    const lock = `crm:pipeline:${seed.companyId}`;
    let sending: ReturnType<typeof send> | undefined;
    let finished = false;
    try {
      await connection`select pg_advisory_lock(hashtextextended(${lock}, 0))`;
      const [{ pid }] = await connection<{ pid: number }[]>`select pg_backend_pid() as pid`;
      sending = send(0);
      void sending.then(() => { finished = true; }, () => { finished = true; });
      await waitForFunnelBlock(pid, () => finished);

      const updated = await app.inject({
        method: 'PATCH', url: `/crm/leads/${initial.leadId}`,
        headers: { authorization: `Bearer ${accessToken}`, 'x-company-id': seed.companyId },
        payload: { expectedVersion: 1, name: 'Lia atualizada', ...patch },
      });
      expect(updated.statusCode).toBe(200);
    } finally {
      try {
        await connection`select pg_advisory_unlock(hashtextextended(${lock}, 0))`;
      } finally {
        connection.release();
        if (sending) await Promise.allSettled([sending]);
      }
    }

    expect(await sending).toMatchObject({ created: true, contactReused: reuse });
    const [entry] = await entries();
    if (reuse) expect(entry.contactId).toBe(initial.leadId);
    else expect(entry.contactId).not.toBe(initial.leadId);
    const [original] = await env.db.select().from(s.crmContacts).where(eq(s.crmContacts.id, initial.leadId));
    expect(original).toMatchObject({ name: 'Lia atualizada', email: 'lia@example.test', phone: '11988881111', ...patch });
  }, 15_000);
});
