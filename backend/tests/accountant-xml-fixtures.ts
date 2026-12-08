import { randomUUID } from 'node:crypto';
import { eq } from 'drizzle-orm';
import * as s from '@gestaonf/database/schema';
import { vi } from 'vitest';
import type { DatabaseService } from '../src/database/database.module.js';
import { emailConfig } from '../src/emails/emails.config.js';
import { EmailsService } from '../src/emails/emails.service.js';
import { EmailDispatchService } from '../src/emails/email-dispatch.service.js';
import { EmailPayloadService } from '../src/emails/email-payload.service.js';
import type { EmailPayload, ResendProviderService } from '../src/emails/resend-provider.service.js';
import { addSeries, createConfirmedSale, createWorld, seedEmission, type Sale, type TestDb, type World } from './nfse-fixtures.js';

export const ACCOUNTANT = 'contador@example.test';

/** Modo de teste do Resend com o contador como destinatário permitido; `env` sobrescreve (ex.: produção). */
export function emailStack(db: TestDb, env: Record<string, string | undefined> = {}) {
  const config = emailConfig({ RESEND_ENABLED: 'true', RESEND_API_KEY: 're_test_key', RESEND_TEST_MODE: 'true', RESEND_TEST_RECIPIENT: ACCOUNTANT, ...env });
  const send = vi.fn(async (_payload: EmailPayload, _idempotencyKey: string) => randomUUID());
  const provider = { config, send } as unknown as ResendProviderService;
  const payloads = new EmailPayloadService();
  const database = { db } as unknown as DatabaseService;
  const emails = new EmailsService(database, provider, payloads);
  const dispatcher = new EmailDispatchService(database, provider, emails, payloads);
  return { config, send, provider, emails, dispatcher };
}

export const PRODUCTION_EMAIL_ENV = { RESEND_TEST_MODE: 'false', RESEND_FROM: 'GestãoNF <no-reply@gestaonf.test>', RESEND_TEST_RECIPIENT: undefined };

/** Nota com data de autorização e XML controlados. `environment` HOMOLOGATION cria (uma vez) a série 2 de homologação. */
export async function seedDocument(db: TestDb, world: World, sale: Sale, opts: { number: number; authorizedAt: Date; status?: 'AUTHORIZED' | 'CANCELLED' | 'SUBSTITUTED'; environment?: 'PRODUCTION' | 'HOMOLOGATION'; xml?: string }) {
  const series = opts.environment === 'HOMOLOGATION' ? await homologationSeries(db, world) : world.series;
  const { document } = await seedEmission(db, world, sale, { dpsStatus: 'AUTHORIZED', number: opts.number, documentStatus: opts.status ?? 'AUTHORIZED', series });
  const xml = opts.xml ?? `<NFSe><nNFSe>${opts.number}</nNFSe></NFSe>`;
  const [row] = await db.update(s.nfseDocuments).set({ authorizedAt: opts.authorizedAt, officialXml: xml }).where(eq(s.nfseDocuments.id, document!.id)).returning();
  return row;
}
const homologation = new Map<string, Awaited<ReturnType<typeof addSeries>>>();
async function homologationSeries(db: TestDb, world: World) {
  const existing = homologation.get(world.company);
  if (existing) return existing;
  const series = await addSeries(db, world, 'HOMOLOGATION', 2);
  homologation.set(world.company, series);
  return series;
}
/** Mundo de produção com venda confirmada e e-mail da contabilidade preenchido. */
export async function productionWorld(db: TestDb, accountingEmail: string | null = ACCOUNTANT) {
  const world = await createWorld(db, 'PRODUCTION');
  await db.update(s.companies).set({ accountingEmail }).where(eq(s.companies.id, world.company));
  const sale = await createConfirmedSale(db, world);
  return { world, sale };
}
