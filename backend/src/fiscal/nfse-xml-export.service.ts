// backend/src/fiscal/nfse-xml-export.service.ts
import { Inject, Injectable, NotFoundException, UnprocessableEntityException } from '@nestjs/common';
import { companies, nfseDocuments } from '@gestaonf/database/schema';
import { and, asc, count, eq, gte, lt, sql } from 'drizzle-orm';
import { Zip, ZipDeflate } from 'fflate';
import { PassThrough, type Readable } from 'node:stream';
import { DatabaseService } from '../database/database.module.js';
import { EMAIL_ATTACHMENT_MAX_BYTES } from '../emails/emails.service.js';

export type XmlPeriod = { year: number; month: number };
export type XmlDb = DatabaseService['db'] | Parameters<Parameters<DatabaseService['db']['transaction']>[0]>[0];
export type XmlCompany = { id: string; tradeName: string; legalName: string | null; taxId: string | null; timezone: string; accountingEmail: string | null };
export type PeriodBounds = { start: Date; end: Date; currentPeriod: string; future: boolean };

const pad = (value: number) => String(value).padStart(2, '0');
export const periodKey = (p: XmlPeriod) => `${p.year}-${pad(p.month)}`;
export const periodLabel = (p: XmlPeriod) => `${pad(p.month)}/${p.year}`;
/** RN15: primeiro caractere, *** e o domínio inteiro. */
export const maskEmail = (address: string) => `${address.slice(0, 1)}***@${address.slice(address.lastIndexOf('@') + 1)}`;
/** RN6 */
export const zipFileName = (taxId: string | null, p: XmlPeriod) => `XMLs-${taxId || 'empresa'}-${periodKey(p)}.zip`;
export const xmlEntryName = (p: XmlPeriod, number: string, accessKey: string) => `${periodKey(p)}/NFSe-${number.replace(/[^0-9A-Za-z-]/g, '')}-${accessKey}.xml`;

export const periodFutureError = () => new UnprocessableEntityException({ code: 'XML_PERIOD_FUTURE', message: 'Escolha um mês que já começou.' });
export const periodEmptyError = (p: XmlPeriod) => new UnprocessableEntityException({ code: 'XML_PERIOD_EMPTY', message: `Não há XMLs autorizados no período ${periodLabel(p)}.` });

export class XmlPackageTooLargeError extends Error { constructor() { super('XML_PACKAGE_TOO_LARGE'); } }
const BATCH = 200;
/** RN6: authorized_at, depois o número como número (varchar: "9" vem antes de "10", por isso o comprimento primeiro) e o id para desempatar a paginação. */
const documentOrder = () => [asc(nfseDocuments.authorizedAt), asc(sql`length(${nfseDocuments.number})`), asc(nfseDocuments.number), asc(nfseDocuments.id)];

/** Único lugar que decide quais notas entram no pacote e em que mês (RN1, RN2, RN6). */
@Injectable()
export class NfseXmlExportService {
  /** Tamanho do lote de leitura; os testes reduzem para exercitar a paginação com poucas notas. */
  batchSize = BATCH;
  constructor(@Inject(DatabaseService) private readonly database: DatabaseService) {}

  async loadCompany(db: XmlDb, companyId: string): Promise<XmlCompany> {
    const [company] = await db.select({ id: companies.id, tradeName: companies.tradeName, legalName: companies.legalName, taxId: companies.taxId, timezone: companies.timezone, accountingEmail: companies.accountingEmail })
      .from(companies).where(eq(companies.id, companyId)).limit(1);
    if (!company) throw new NotFoundException('Empresa não encontrada');
    return company;
  }

  /** Limites do mês e mês corrente no fuso da empresa, calculados pelo PostgreSQL (RN2, RN4). */
  async resolvePeriod(db: XmlDb, timezone: string, p: XmlPeriod, now = new Date()): Promise<PeriodBounds> {
    const [row] = await db.execute<{ start: Date | string; end: Date | string; current: string }>(sql`select
      (make_date(${p.year}::int, ${p.month}::int, 1)::timestamp at time zone ${timezone}) as "start",
      ((make_date(${p.year}::int, ${p.month}::int, 1) + interval '1 month')::timestamp at time zone ${timezone}) as "end",
      to_char(${now.toISOString()}::timestamptz at time zone ${timezone}, 'YYYY-MM') as "current"`);
    return { start: new Date(row.start), end: new Date(row.end), currentPeriod: row.current, future: periodKey(p) > row.current };
  }

  eligible(companyId: string, bounds: PeriodBounds) {
    return and(eq(nfseDocuments.companyId, companyId), eq(nfseDocuments.environment, 'PRODUCTION'), eq(nfseDocuments.status, 'AUTHORIZED'),
      gte(nfseDocuments.authorizedAt, bounds.start), lt(nfseDocuments.authorizedAt, bounds.end));
  }

  async countDocuments(db: XmlDb, companyId: string, bounds: PeriodBounds) {
    const [row] = await db.select({ value: count() }).from(nfseDocuments).where(this.eligible(companyId, bounds));
    return row.value;
  }

  private async firstYear(db: XmlDb, company: XmlCompany): Promise<number | null> {
    const [row] = await db.execute<{ year: number | null }>(sql`select extract(year from (min(${nfseDocuments.authorizedAt}) at time zone ${company.timezone}))::int as "year"
      from ${nfseDocuments} where ${nfseDocuments.companyId} = ${company.id} and ${nfseDocuments.environment} = 'PRODUCTION' and ${nfseDocuments.status} = 'AUTHORIZED'`);
    return row?.year ?? null;
  }

  async summary(companyId: string, p: XmlPeriod, now = new Date()) {
    const db = this.database.db;
    const company = await this.loadCompany(db, companyId);
    const bounds = await this.resolvePeriod(db, company.timezone, p, now);
    if (bounds.future) throw periodFutureError();
    const [documentCount, firstYear] = await Promise.all([this.countDocuments(db, companyId, bounds), this.firstYear(db, company)]);
    return {
      period: periodKey(p), currentPeriod: bounds.currentPeriod, firstYear, documentCount, fileName: zipFileName(company.taxId, p),
      accountingEmail: company.accountingEmail ? { configured: true, masked: maskEmail(company.accountingEmail) } : { configured: false, masked: null },
    };
  }

  /** Notas elegíveis em lotes, na ordem do RN6: authorized_at, número e id (desempate da paginação). */
  private async *documents(db: XmlDb, companyId: string, bounds: PeriodBounds) {
    // O cursor usa o texto do timestamptz (microssegundos) para não perder precisão no caminho de volta ao SQL.
    let after: { at: string; number: string; id: string } | null = null;
    for (;;) {
      const page: { id: string; number: string; accessKey: string; officialXml: string; authorizedAt: Date; cursorAt: string }[] = await db.select({ cursorAt: sql<string>`${nfseDocuments.authorizedAt}::text`, id: nfseDocuments.id, number: nfseDocuments.number, accessKey: nfseDocuments.accessKey, officialXml: nfseDocuments.officialXml, authorizedAt: nfseDocuments.authorizedAt })
        .from(nfseDocuments)
        .where(and(this.eligible(companyId, bounds), after ? sql`(${nfseDocuments.authorizedAt}, length(${nfseDocuments.number}), ${nfseDocuments.number}, ${nfseDocuments.id}) > (${after.at}::timestamptz, ${after.number.length}::int, ${after.number}, ${after.id}::uuid)` : undefined))
        .orderBy(...documentOrder()).limit(this.batchSize);
      yield* page;
      if (page.length < this.batchSize) return;
      const last = page[page.length - 1];
      after = { at: last.cursorAt, number: last.number, id: last.id };
    }
  }

  /**
   * Único montador do zip. `onChunk` recebe os bytes em ordem; `stop` é consultado a cada nota e devolve o erro que interrompe a geração.
   * ZipDeflate é síncrono: cada push entrega os bytes antes de voltar.
   */
  private async writeZip(db: XmlDb, companyId: string, p: XmlPeriod, bounds: PeriodBounds, onChunk: (chunk: Uint8Array) => void, stop: () => Error | null = () => null) {
    let failure: Error | null = null;
    let finished = false;
    const zip = new Zip((error, chunk, final) => { if (error) { failure = error; return; } onChunk(chunk); if (final) finished = true; });
    let total = 0;
    for await (const document of this.documents(db, companyId, bounds)) {
      const entry = new ZipDeflate(xmlEntryName(p, document.number, document.accessKey), { level: 6 });
      entry.mtime = document.authorizedAt;
      zip.add(entry);
      entry.push(Buffer.from(document.officialXml, 'utf8'), true);
      if (failure) throw failure;
      const interrupted = stop();
      if (interrupted) throw interrupted;
      total += 1;
    }
    zip.end();
    if (failure) throw failure;
    const interrupted = stop();
    if (interrupted) throw interrupted;
    if (!finished) throw new Error('Zip não finalizado');
    return total;
  }

  /** Pacote para anexo (RN7): para assim que passar do limite. */
  async buildZipBuffer(db: XmlDb, company: XmlCompany, p: XmlPeriod, bounds: PeriodBounds, limit = EMAIL_ATTACHMENT_MAX_BYTES) {
    const chunks: Uint8Array[] = [];
    let size = 0;
    const documentCount = await this.writeZip(db, company.id, p, bounds, chunk => { chunks.push(chunk); size += chunk.length; }, () => size > limit ? new XmlPackageTooLargeError() : null);
    return { content: Buffer.concat(chunks), fileName: zipFileName(company.taxId, p), documentCount };
  }

  /** Empresa, limites e quantidade de notas do mês; recusa só o mês futuro. Quem chama decide quando recusar o mês vazio (Spec Nero XMLs D3). */
  async preparePeriod(db: XmlDb, companyId: string, p: XmlPeriod, now = new Date()) {
    const company = await this.loadCompany(db, companyId);
    const bounds = await this.resolvePeriod(db, company.timezone, p, now);
    if (bounds.future) throw periodFutureError();
    const documentCount = await this.countDocuments(db, companyId, bounds);
    return { company, bounds, documentCount };
  }

  /** Pacote do mês para envio como arquivo pelo Nero: recusa mês futuro e vazio e para ao passar de `limit` (Spec Nero XMLs RN9). */
  async buildPackage(companyId: string, p: XmlPeriod, limit: number, now = new Date()) {
    const db = this.database.db;
    const { company, bounds, documentCount } = await this.preparePeriod(db, companyId, p, now);
    if (!documentCount) throw periodEmptyError(p);
    return this.buildZipBuffer(db, company, p, bounds, limit);
  }

  /** Download (RN5, RN4): valida antes de começar a responder; depois escreve o zip direto no stream. */
  async openDownload(companyId: string, p: XmlPeriod, now = new Date()): Promise<{ fileName: string; stream: Readable }> {
    const db = this.database.db;
    const { company, bounds, documentCount } = await this.preparePeriod(db, companyId, p, now);
    if (!documentCount) throw periodEmptyError(p);
    const stream = new PassThrough();
    // Sem controle de backpressure: o volume mensal do Simples é de poucos MB. Uma falha no meio interrompe o download,
    // e o cliente que desiste (stream destruído) interrompe a leitura das notas.
    void this.writeZip(db, companyId, p, bounds, chunk => { stream.write(chunk); }, () => stream.destroyed ? new Error('Download interrompido') : null)
      .then(() => stream.end(), (error: unknown) => stream.destroy(error instanceof Error ? error : new Error(String(error))));
    return { fileName: zipFileName(company.taxId, p), stream };
  }
}
