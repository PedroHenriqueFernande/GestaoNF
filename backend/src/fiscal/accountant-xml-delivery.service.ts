// backend/src/fiscal/accountant-xml-delivery.service.ts
import { ConflictException, Inject, Injectable, Logger, UnprocessableEntityException } from '@nestjs/common';
import { accountantXmlDeliveries, emailMessages, nfseDocumentEvents, nfseDps } from '@gestaonf/database/schema';
import { and, desc, eq, lt, sql } from 'drizzle-orm';
import { createHash, randomUUID } from 'node:crypto';
import { DatabaseService } from '../database/database.module.js';
import { EMAIL_ATTACHMENT_MAX_BYTES, emailErrorCode, EmailsService, type EmailTransaction } from '../emails/emails.service.js';
import { companyAvailable } from '../accounts/account-policy.js';
import { readCompanySettings } from '../companies/company-settings.js';
import { statusIn } from './company-fiscal-lock.js';
import { DPS_IN_PROGRESS, EVENT_IN_PROGRESS } from './sale-fiscal-state.js';
import { ResendProviderService } from '../emails/resend-provider.service.js';
import { isUniqueViolation, violatedConstraint } from '../common/validate.js';
import { maskEmail, NfseXmlExportService, periodEmptyError, periodKey, periodLabel, XmlPackageTooLargeError, type XmlCompany, type XmlDb, type XmlPeriod } from './nfse-xml-export.service.js';

type DeliveryRow = typeof accountantXmlDeliveries.$inferSelect;
export type XmlDeliveryStatus = 'QUEUED' | 'SENT' | 'FAILED' | 'EMPTY';
export type XmlDeliveryView = { id: string; createdAt: Date; period: string; recipientMasked: string; trigger: 'MANUAL' | 'AUTOMATIC'; documentCount: number; status: XmlDeliveryStatus; failureCode: string | null };

const FAILED_SEND = ['FAILED', 'UNKNOWN', 'CANCELED'];
const FAILED_DELIVERY = ['FAILED', 'BOUNCED', 'COMPLAINED', 'SUPPRESSED'];
/** RN14: único lugar que traduz envio + e-mail no status exibido. */
export function deliveryDisplayStatus(status: string, email: { sendStatus: string | null; deliveryStatus: string | null }): XmlDeliveryStatus {
  if (status === 'EMPTY') return 'EMPTY';
  if (status === 'FAILED') return 'FAILED';
  if (email.sendStatus && FAILED_SEND.includes(email.sendStatus)) return 'FAILED';
  if (email.deliveryStatus && FAILED_DELIVERY.includes(email.deliveryStatus)) return 'FAILED';
  return email.sendStatus === 'ACCEPTED' ? 'SENT' : 'QUEUED';
}
const present = (row: DeliveryRow, email: { sendStatus: string | null; deliveryStatus: string | null }): XmlDeliveryView => ({
  id: row.id, createdAt: row.createdAt, period: row.period.slice(0, 7), recipientMasked: maskEmail(row.recipient), trigger: row.trigger as XmlDeliveryView['trigger'],
  documentCount: row.documentCount, status: deliveryDisplayStatus(row.status, email), failureCode: row.failureCode,
});
const formatCnpj = (taxId: string | null) => taxId && taxId.length === 14 ? `${taxId.slice(0, 2)}.${taxId.slice(2, 5)}.${taxId.slice(5, 8)}/${taxId.slice(8, 12)}-${taxId.slice(12)}` : (taxId ?? 'não informado');
/** Nomes cadastrados podem ter quebra de linha; assunto e corpo levam cada um numa linha só. */
const oneLine = (value: string) => value.replace(/[\r\n]+/g, ' ').trim();
/** Seção 10.0 da Spec. */
export function accountantEmail(company: XmlCompany, p: XmlPeriod, documentCount: number, fileName: string) {
  return {
    to: company.accountingEmail!,
    subject: `XMLs das NFS-e de ${periodLabel(p)} - ${oneLine(company.tradeName)}`.slice(0, 200).trim(),
    message: ['Olá,', '', `Segue em anexo o arquivo ${fileName} com os XMLs das NFS-e de produção autorizadas no mês.`, '',
      `Empresa: ${oneLine(company.legalName || company.tradeName)}`, `CNPJ: ${formatCnpj(company.taxId)}`, `Mês: ${periodLabel(p)}`, `Quantidade de notas: ${documentCount}`, '',
      'Este é um e-mail automático, não responda.'].join('\n'),
  };
}
type Candidate = { companyId: string; ownerUserId: string; period: string; localDay: number };
type AutomaticResult = 'QUEUED' | 'EMPTY' | 'FAILED' | 'DEFERRED' | 'RETRY' | 'SKIPPED';
/** Recusas definitivas da base de e-mail no envio automático. Limite diário e e-mail desativado tentam de novo no próximo tick. */
const AUTOMATIC_FAILURES: Record<string, string> = { EMAIL_RECIPIENT_NOT_ALLOWED: 'RECIPIENT_NOT_ALLOWED', EMAIL_RECIPIENT_SUPPRESSED: 'RECIPIENT_SUPPRESSED', EMAIL_SENDER_NOT_MEMBER: 'SENDER_UNAVAILABLE' };

const keyReused = () => new ConflictException({ code: 'XML_DELIVERY_KEY_REUSED', message: 'Esta solicitação já foi usada para outro envio.' });
const emailMissing = () => new UnprocessableEntityException({ code: 'ACCOUNTING_EMAIL_MISSING', message: 'Cadastre o e-mail da contabilidade no cadastro da empresa.' });
const tooLarge = () => new UnprocessableEntityException({ code: 'XML_PACKAGE_TOO_LARGE', message: 'O arquivo passou de 10 MB e não pode ir por e-mail. Use Baixar pasta com XMLs.' });
const manualRequestHash = (p: XmlPeriod) => createHash('sha256').update(JSON.stringify({ year: p.year, month: p.month })).digest('hex');
/** Envio manual com o destinatário completo (o Nero confere com ele) e se foi criado agora ou já existia pela chave. */
export type ManualDelivery = { view: XmlDeliveryView; recipient: string; created: boolean };

@Injectable()
export class AccountantXmlDeliveryService {
  private readonly logger = new Logger(AccountantXmlDeliveryService.name);
  /** Limite do anexo; os testes reduzem para exercitar o RN7. */
  attachmentLimit = EMAIL_ATTACHMENT_MAX_BYTES;
  constructor(@Inject(DatabaseService) private readonly database: DatabaseService, @Inject(NfseXmlExportService) private readonly exports: NfseXmlExportService,
    @Inject(EmailsService) private readonly emails: EmailsService, @Inject(ResendProviderService) private readonly provider: ResendProviderService) {}

  private async byKey(db: XmlDb, companyId: string, key: string, requestHash: string): Promise<ManualDelivery | null> {
    const [row] = await db.select({ d: accountantXmlDeliveries, sendStatus: emailMessages.sendStatus, deliveryStatus: emailMessages.deliveryStatus }).from(accountantXmlDeliveries)
      .leftJoin(emailMessages, eq(emailMessages.id, accountantXmlDeliveries.emailMessageId))
      .where(and(eq(accountantXmlDeliveries.companyId, companyId), eq(accountantXmlDeliveries.requestKey, key))).limit(1);
    if (!row) return null;
    if (row.d.requestHash !== requestHash) throw keyReused();
    return { view: present(row.d, row), recipient: row.d.recipient, created: false };
  }

  /** RN9 e seção 9.1 da Spec: envio manual do site. O corpo transacional é sendManualInTx. */
  async sendManual(companyId: string, userId: string, key: string, p: XmlPeriod): Promise<XmlDeliveryView> {
    const requestHash = manualRequestHash(p);
    const existing = await this.byKey(this.database.db, companyId, key, requestHash);
    if (existing) return existing.view;
    try {
      const result = await this.database.db.transaction(tx => this.sendManualInTx(tx, companyId, userId, key, p));
      if (result.created) this.logger.log({ event: 'accountant_xml_manual', deliveryId: result.view.id, companyId, period: periodKey(p), documentCount: result.view.documentCount });
      return result.view;
    } catch (error) {
      // Clique duplo simultâneo: a outra transação gravou a mesma chave primeiro.
      if (isUniqueViolation(error) && violatedConstraint(error) === 'accountant_xml_deliveries_request_key_uq') {
        const winner = await this.byKey(this.database.db, companyId, key, requestHash);
        if (winner) return winner.view;
      }
      throw error;
    }
  }

  /**
   * Corpo do envio manual na transação recebida (site e Nero, Spec Nero XMLs D4). A mesma chave devolve o envio já gravado.
   * Não registra log: o ensaio do Nero desfaz a transação, e cada chamador registra depois do commit.
   */
  async sendManualInTx(tx: EmailTransaction, companyId: string, userId: string, key: string, p: XmlPeriod): Promise<ManualDelivery> {
    const requestHash = manualRequestHash(p);
    const existing = await this.byKey(tx, companyId, key, requestHash);
    if (existing) return existing;
    const { company, bounds, documentCount } = await this.exports.preparePeriod(tx, companyId, p);
    if (!company.accountingEmail) throw emailMissing();
    if (!documentCount) throw periodEmptyError(p);
    const pkg = await this.exports.buildZipBuffer(tx, company, p, bounds, this.attachmentLimit).catch((error: unknown) => { throw error instanceof XmlPackageTooLargeError ? tooLarge() : error; });
    const id = randomUUID();
    const email = await this.emails.enqueueInTx(tx, { companyId, userId }, accountantEmail(company, p, pkg.documentCount, pkg.fileName), `accountant-xml/${id}`, 'ACCOUNTANT_XML', undefined,
      { filename: pkg.fileName, contentType: 'application/zip', content: pkg.content });
    const [row] = await tx.insert(accountantXmlDeliveries).values({ id, companyId, period: `${periodKey(p)}-01`, trigger: 'MANUAL', requestedByUserId: userId, requestKey: key, requestHash,
      recipient: company.accountingEmail, documentCount: pkg.documentCount, zipSizeBytes: pkg.content.length, status: 'QUEUED', emailMessageId: email.id }).returning();
    return { view: present(row, { sendStatus: email.sendStatus, deliveryStatus: email.deliveryStatus }), recipient: company.accountingEmail, created: true };
  }

  /** RN14: 12 envios mais recentes da empresa. */
  async list(companyId: string) {
    const rows = await this.database.db.select({ d: accountantXmlDeliveries, sendStatus: emailMessages.sendStatus, deliveryStatus: emailMessages.deliveryStatus }).from(accountantXmlDeliveries)
      .leftJoin(emailMessages, eq(emailMessages.id, accountantXmlDeliveries.emailMessageId))
      .where(eq(accountantXmlDeliveries.companyId, companyId))
      .orderBy(desc(accountantXmlDeliveries.createdAt), desc(accountantXmlDeliveries.id)).limit(12);
    return { items: rows.map(row => present(row.d, row)) };
  }

  /** RN10 a RN12 (seção 9.2 da Spec). Uma empresa com erro não interrompe as outras. */
  async runMonthlyAutomation(now = new Date()) {
    const report = { queued: 0, empty: 0, failed: 0, deferred: 0, retry: 0 };
    if (!this.provider.config.enabled) return report;
    const at = now.toISOString();
    const local = sql`(${at}::timestamptz at time zone c.timezone)`;
    const candidates = await this.database.db.execute<Candidate>(sql`select c.id as "companyId", a.owner_user_id as "ownerUserId",
        to_char(date_trunc('month', ${local}) - interval '1 month', 'YYYY-MM-DD') as "period", extract(day from ${local})::int as "localDay"
      from companies c join accounts a on a.id = c.account_id
      where c.accounting_email is not null and ${companyAvailable(sql`c.id`)}
        and not exists (select 1 from company_settings s where s.company_id = c.id and not s.accountant_xml_auto_send)
        and extract(day from ${local}) between 1 and 5 and extract(hour from ${local}) >= 6
        and not exists (select 1 from accountant_xml_deliveries d where d.company_id = c.id and d.trigger = 'AUTOMATIC'
          and d.period = (date_trunc('month', ${local}) - interval '1 month')::date)
      order by c.id`);
    for (const candidate of candidates) {
      // Defesa final: nada que aconteça numa empresa pode impedir as seguintes (seção 9.2.3 da Spec).
      const result = await this.processAutomatic(candidate, now).catch((error: unknown): AutomaticResult => {
        this.logger.error({ event: 'accountant_xml_automation_failed', companyId: candidate.companyId, period: candidate.period.slice(0, 7), errorType: error instanceof Error ? error.name : 'Unknown', code: null });
        return 'RETRY';
      });
      if (result !== 'SKIPPED') report[result.toLowerCase() as keyof typeof report] += 1;
    }
    return report;
  }

  /** Lock por empresa e mês e reconferência: dois workers ou dois ticks nunca gravam duas vezes (o índice único é a garantia final). */
  private async claimAutomatic(tx: XmlDb, c: Candidate) {
    await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${`accountant-xml:${c.companyId}:${c.period}`}, 0))`);
    const [existing] = await tx.select({ id: accountantXmlDeliveries.id }).from(accountantXmlDeliveries)
      .where(and(eq(accountantXmlDeliveries.companyId, c.companyId), eq(accountantXmlDeliveries.trigger, 'AUTOMATIC'), eq(accountantXmlDeliveries.period, c.period))).limit(1);
    return !existing;
  }

  /** RN11: DPS de produção em andamento reservada antes do fim do período, ou cancelamento de produção em andamento. */
  private async hasPendingProduction(tx: XmlDb, companyId: string, end: Date) {
    const [dps] = await tx.select({ id: nfseDps.id }).from(nfseDps).where(and(eq(nfseDps.companyId, companyId), eq(nfseDps.environment, 'PRODUCTION'), statusIn(nfseDps.status, DPS_IN_PROGRESS), lt(nfseDps.reservedAt, end))).limit(1);
    if (dps) return true;
    const [event] = await tx.select({ id: nfseDocumentEvents.id }).from(nfseDocumentEvents).where(and(eq(nfseDocumentEvents.companyId, companyId), eq(nfseDocumentEvents.environment, 'PRODUCTION'), statusIn(nfseDocumentEvents.status, EVENT_IN_PROGRESS))).limit(1);
    return !!event;
  }

  private async processAutomatic(c: Candidate, now: Date): Promise<AutomaticResult> {
    const p = { year: Number(c.period.slice(0, 4)), month: Number(c.period.slice(5, 7)) };
    const context = { companyId: c.companyId, period: periodKey(p) };
    try {
      return await this.database.db.transaction(async (tx): Promise<AutomaticResult> => {
        if (!(await this.claimAutomatic(tx, c))) return 'SKIPPED';
        // Chave desligada entre a seleção e a trava (Spec Configurações RF2.2).
        if (!(await readCompanySettings(tx, c.companyId)).accountantXmlAutoSend) return 'SKIPPED';
        const company = await this.exports.loadCompany(tx, c.companyId);
        if (!company.accountingEmail) return 'SKIPPED';
        const bounds = await this.exports.resolvePeriod(tx, company.timezone, p, now);
        if (await this.hasPendingProduction(tx, c.companyId, bounds.end)) {
          if (c.localDay < 5) { this.logger.log({ event: 'accountant_xml_deferred', ...context }); return 'DEFERRED'; }
          this.logger.warn({ event: 'accountant_xml_deferral_expired', ...context });
        }
        const base = { companyId: c.companyId, period: c.period, trigger: 'AUTOMATIC', recipient: company.accountingEmail };
        const documentCount = await this.exports.countDocuments(tx, c.companyId, bounds);
        if (!documentCount) {
          await tx.insert(accountantXmlDeliveries).values({ ...base, documentCount: 0, status: 'EMPTY' });
          this.logger.log({ event: 'accountant_xml_automatic', ...context, result: 'EMPTY' });
          return 'EMPTY';
        }
        let pkg: Awaited<ReturnType<NfseXmlExportService['buildZipBuffer']>>;
        try { pkg = await this.exports.buildZipBuffer(tx, company, p, bounds, this.attachmentLimit); }
        catch (error) {
          if (!(error instanceof XmlPackageTooLargeError)) throw error;
          await tx.insert(accountantXmlDeliveries).values({ ...base, documentCount, status: 'FAILED', failureCode: 'TOO_LARGE' });
          this.logger.warn({ event: 'accountant_xml_automatic', ...context, result: 'TOO_LARGE' });
          return 'FAILED';
        }
        const id = randomUUID();
        const email = await this.emails.enqueueInTx(tx, { companyId: c.companyId, userId: c.ownerUserId }, accountantEmail(company, p, pkg.documentCount, pkg.fileName), `accountant-xml/${id}`, 'ACCOUNTANT_XML', undefined,
          { filename: pkg.fileName, contentType: 'application/zip', content: pkg.content });
        await tx.insert(accountantXmlDeliveries).values({ ...base, id, documentCount: pkg.documentCount, zipSizeBytes: pkg.content.length, status: 'QUEUED', emailMessageId: email.id });
        this.logger.log({ event: 'accountant_xml_automatic', ...context, deliveryId: id, documentCount: pkg.documentCount, result: 'QUEUED' });
        return 'QUEUED';
      });
    } catch (error) {
      if (isUniqueViolation(error) && violatedConstraint(error) === 'accountant_xml_deliveries_auto_uq') return 'SKIPPED';
      const failureCode = AUTOMATIC_FAILURES[emailErrorCode(error) ?? ''];
      if (!failureCode) {
        this.logger.error({ event: 'accountant_xml_automation_failed', ...context, errorType: error instanceof Error ? error.name : 'Unknown', code: emailErrorCode(error) ?? null });
        return 'RETRY';
      }
      // A transação anterior foi desfeita; o registro da falha vai numa transação nova, com a mesma reconferência.
      return this.recordAutomaticFailure(c, p, now, failureCode, context);
    }
  }

  /** Grava o FAILED de uma recusa definitiva. Se esta transação também falhar, nada é gravado e o próximo tick tenta de novo. */
  private async recordAutomaticFailure(c: Candidate, p: XmlPeriod, now: Date, failureCode: string, context: { companyId: string; period: string }): Promise<AutomaticResult> {
    try {
      return await this.database.db.transaction(async (tx): Promise<AutomaticResult> => {
        if (!(await this.claimAutomatic(tx, c))) return 'SKIPPED';
        if (!(await readCompanySettings(tx, c.companyId)).accountantXmlAutoSend) return 'SKIPPED';
        const company = await this.exports.loadCompany(tx, c.companyId);
        if (!company.accountingEmail) return 'SKIPPED';
        const bounds = await this.exports.resolvePeriod(tx, company.timezone, p, now);
        const documentCount = await this.exports.countDocuments(tx, c.companyId, bounds);
        await tx.insert(accountantXmlDeliveries).values({ companyId: c.companyId, period: c.period, trigger: 'AUTOMATIC', recipient: company.accountingEmail, documentCount, status: 'FAILED', failureCode });
        this.logger.warn({ event: 'accountant_xml_automatic', ...context, result: failureCode });
        return 'FAILED';
      });
    } catch (error) {
      if (isUniqueViolation(error) && violatedConstraint(error) === 'accountant_xml_deliveries_auto_uq') return 'SKIPPED';
      this.logger.error({ event: 'accountant_xml_automation_failed', ...context, errorType: error instanceof Error ? error.name : 'Unknown', code: null, failureCode });
      return 'RETRY';
    }
  }
}
