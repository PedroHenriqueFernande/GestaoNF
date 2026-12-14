import * as s from '@gestaonf/database/schema';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createMultiCompanyKit, say, type MultiCompanyKit } from '../helpers/nero-multicompany-kit.js';

describe('Spec RLS 03, R1 (T-V4): mídia recebida pelo Nero guarda o arquivo no contexto da empresa', () => {
  let sk: MultiCompanyKit;
  beforeAll(async () => { sk = await createMultiCompanyKit({ storage: 'real', companies: ['A'] }); }, 90_000);
  afterAll(async () => { await sk?.close(); });

  it('PDF de um turno com uma empresa elegível: STORED, READY e PUT no contexto user da empresa', async () => {
    // Cenário de nero-multicompany.test.ts, 'uma empresa só (D15)': uma empresa elegível, PDF e um turno do Nilo.
    const company = sk.companies.A;
    const eventId = await sk.inbox('', {
      messageType: 'document', messageText: null, payload: { source: 'WAHA', media: { mimetype: 'application/pdf', filename: 'unica.pdf' } },
    });
    sk.model.script = [say('Guardei o arquivo 1.')];
    await sk.nilo.processInboxEvent(eventId, sk.activationId);
    const conversationId = (await sk.conversation())!.id;

    const [event] = await sk.db.select().from(s.whatsappInboxEvents).where(eq(s.whatsappInboxEvents.id, eventId));
    expect(event).toMatchObject({ mediaStatus: 'STORED', mediaError: null });
    const [file] = await sk.db.select().from(s.storedFiles).where(eq(s.storedFiles.id, event.storedFileId!));
    expect(file).toMatchObject({ companyId: company.companyId, status: 'READY' });
    expect(sk.storage!.r2!.put).toHaveBeenCalledTimes(1);
    expect(sk.storage!.r2!.contexts).toEqual([expect.objectContaining({ kind: 'user', companyIds: [company.companyId] })]);
    // hasStored sem contexto do chamador (como em nilo.service.ts:540).
    const ctx = { companyId: company.companyId, companyLinkId: company.companyLinkId, userId: sk.ownerId };
    expect(await sk.media.hasStored(conversationId, ctx, [eventId])).toBe(true);
  });
});
