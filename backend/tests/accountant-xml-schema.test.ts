import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { eq } from 'drizzle-orm';
import * as s from '@gestaonf/database/schema';
import { createIsolatedDatabase, createWorld, type World } from './nfse-fixtures.js';

let env: Awaited<ReturnType<typeof createIsolatedDatabase>>;
let world: World;
beforeAll(async () => { env = await createIsolatedDatabase('xml_schema'); world = await createWorld(env.db, 'PRODUCTION'); });
afterAll(async () => { await env?.drop(); });

const base = () => ({ id: randomUUID(), companyId: world.company, period: '2026-11-01', recipient: 'contador@example.test', documentCount: 0 });

/** E-mail mínimo do outbox, só para satisfazer as FKs. */
async function minimalEmail() {
  const [row] = await env.db.insert(s.emailMessages).values({ companyId: world.company, createdByUserId: world.owner, requestKey: `schema/${randomUUID()}`, requestHash: '0'.repeat(64), purpose: 'ACCOUNTANT_XML', fromAddress: 'x@gestaonf.test', toAddress: 'contador@example.test', subject: 'x', textBody: 'x', htmlBody: 'x', testMode: true }).returning();
  return row;
}
const manual = (email: { id: string }, month: string, extra: Partial<typeof s.accountantXmlDeliveries.$inferInsert> = {}) => ({
  ...base(), period: month, trigger: 'MANUAL' as const, status: 'QUEUED' as const, requestedByUserId: world.owner, requestKey: randomUUID(), requestHash: 'a'.repeat(64), emailMessageId: email.id, ...extra,
});
/** O drizzle embrulha o erro do driver; a constraint violada fica na causa. */
const violates = (constraint: string) => ({ cause: { constraint_name: constraint } });

describe('migration 0072', () => {
  it('aceita a chave fiscal.xml_export nas permissões', async () => {
    const [user] = await env.db.insert(s.users).values({ name: 'Membro', email: `${randomUUID()}@example.test`, emailVerifiedAt: new Date() }).returning();
    const [account] = await env.db.select().from(s.accounts).limit(1);
    await expect(env.db.insert(s.accountMembers).values({ accountId: account.id, userId: user.id, roleLabel: 'COLLABORATOR', permissions: ['fiscal.xml_export'] })).resolves.toBeDefined();
  });
  it('permite um único envio automático por empresa e mês', async () => {
    await env.db.insert(s.accountantXmlDeliveries).values({ ...base(), trigger: 'AUTOMATIC', status: 'EMPTY' });
    await expect(env.db.insert(s.accountantXmlDeliveries).values({ ...base(), trigger: 'AUTOMATIC', status: 'EMPTY' })).rejects.toMatchObject(violates('accountant_xml_deliveries_auto_uq'));
  });
  it('exige autor, chave e hash no envio manual', async () => {
    const email = await minimalEmail();
    await expect(env.db.insert(s.accountantXmlDeliveries).values(manual(email, '2026-10-01', { requestHash: null }))).rejects.toMatchObject(violates('accountant_xml_deliveries_manual_chk'));
    await expect(env.db.insert(s.accountantXmlDeliveries).values(manual(email, '2026-10-01', { requestedByUserId: null }))).rejects.toMatchObject(violates('accountant_xml_deliveries_manual_chk'));
  });
  it('nunca grava EMPTY nem FAILED em envio manual', async () => {
    await expect(env.db.insert(s.accountantXmlDeliveries).values(manual({ id: randomUUID() }, '2026-10-01', { status: 'EMPTY', emailMessageId: null }))).rejects.toMatchObject(violates('accountant_xml_deliveries_manual_status_chk'));
    await expect(env.db.insert(s.accountantXmlDeliveries).values(manual({ id: randomUUID() }, '2026-10-01', { status: 'FAILED', emailMessageId: null, failureCode: 'TOO_LARGE' }))).rejects.toMatchObject(violates('accountant_xml_deliveries_manual_status_chk'));
  });
  it('recusa a mesma chave de solicitação na mesma empresa', async () => {
    const email = await minimalEmail(), other = await minimalEmail(), key = randomUUID();
    await env.db.insert(s.accountantXmlDeliveries).values(manual(email, '2026-07-01', { requestKey: key }));
    await expect(env.db.insert(s.accountantXmlDeliveries).values(manual(other, '2026-06-01', { requestKey: key }))).rejects.toMatchObject(violates('accountant_xml_deliveries_request_key_uq'));
  });
  it('exige e-mail na fila e só aceita QUEUED com e-mail', async () => {
    await expect(env.db.insert(s.accountantXmlDeliveries).values(manual({ id: randomUUID() }, '2026-05-01', { emailMessageId: null }))).rejects.toMatchObject(violates('accountant_xml_deliveries_queued_chk'));
  });
  it('recusa período fora do dia 1 e FAILED sem código', async () => {
    await expect(env.db.insert(s.accountantXmlDeliveries).values({ ...base(), period: '2026-09-02', trigger: 'AUTOMATIC', status: 'EMPTY' })).rejects.toMatchObject(violates('accountant_xml_deliveries_period_chk'));
    await expect(env.db.insert(s.accountantXmlDeliveries).values({ ...base(), period: '2026-08-01', trigger: 'AUTOMATIC', status: 'FAILED' })).rejects.toMatchObject(violates('accountant_xml_deliveries_failed_chk'));
  });
  it('limita o tamanho do anexo e exige nome de arquivo', async () => {
    const email = await minimalEmail();
    const attachment = (extra: Partial<typeof s.emailAttachments.$inferInsert>) => ({ emailMessageId: email.id, filename: 'XMLs.zip', contentType: 'application/zip', content: Buffer.from('zip'), sizeBytes: 3, sha256: 'b'.repeat(64), ...extra });
    await expect(env.db.insert(s.emailAttachments).values(attachment({ sizeBytes: 0 }))).rejects.toMatchObject(violates('email_attachments_size_chk'));
    await expect(env.db.insert(s.emailAttachments).values(attachment({ sizeBytes: 10 * 1024 * 1024 + 1 }))).rejects.toMatchObject(violates('email_attachments_size_chk'));
    await expect(env.db.insert(s.emailAttachments).values(attachment({ filename: '   ' }))).rejects.toMatchObject(violates('email_attachments_filename_chk'));
    await expect(env.db.insert(s.emailAttachments).values(attachment({}))).resolves.toBeDefined();
    await expect(env.db.insert(s.emailAttachments).values(attachment({}))).rejects.toMatchObject(violates('email_attachments_message_filename_uq'));
  });
  it('guarda o e-mail da contabilidade na empresa', async () => {
    const [row] = await env.db.update(s.companies).set({ accountingEmail: 'contador@example.test' }).where(eq(s.companies.id, world.company)).returning();
    expect(row.accountingEmail).toBe('contador@example.test');
  });
});
