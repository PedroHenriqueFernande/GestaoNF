import { ConflictException, HttpException, Inject, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { companies, companyLogoFiles, crmContacts, crmForms, crmLeadEntries } from '@gestaonf/database/schema';
import { and, eq, isNull, or, sql } from 'drizzle-orm';
import { z } from 'zod';
import { companyOperational } from '../accounts/account-policy.js';
import { CompanyLogoService, publicLogoJoin } from '../companies/company-logo.service.js';
import { RequestThrottleService } from '../common/request-throttle.service.js';
import { isUniqueViolation } from '../common/validate.js';
import { DatabaseService } from '../database/database.module.js';
import { runWithContext, type TenantContext } from '../database/tenant-context.js';
import { commandHash, lockKeys, type CrmTx } from './crm-normalization.js';
import {
  buildFormResponse, normalizedAnswers, originalAnswerFields, parsePublic, publicSubmissionSchema,
  type PublicSubmission, type SubmittedProfile,
} from './form-answers.js';
import { SLUG_PATTERN, consentText, defaultThankYou, formFieldsSchema } from './form.schemas.js';
import { LeadCaptureService } from './lead-capture.service.js';

const formNotFound = () => new NotFoundException({ statusCode: 404, code: 'FORM_NOT_FOUND', message: 'Formulário não encontrado.' });
const publicContext = (companyId: string): TenantContext => ({ kind: 'public', userId: null, companyIds: [companyId] });
const formInactive = () => new ConflictException({ statusCode: 409, code: 'FORM_INACTIVE', message: 'Este formulário não está mais recebendo respostas.' });
const formUnavailable = () => new ConflictException({ statusCode: 409, code: 'FORM_UNAVAILABLE', message: 'Formulário indisponível no momento.' });
const formChanged = () => new ConflictException({ statusCode: 409, code: 'FORM_CHANGED', message: 'Este formulário foi atualizado. Revise suas respostas e envie novamente.' });
const conflict = () => new ConflictException({ statusCode: 409, code: 'IDEMPOTENCY_CONFLICT', message: 'Envio repetido com dados diferentes.' });
const submissionKey = z.uuid({ error: 'Idempotency-Key inválida' });
const rejectedCodes = new Set(['FORM_NOT_FOUND', 'FORM_INACTIVE', 'FORM_UNAVAILABLE', 'FORM_CHANGED', 'IDEMPOTENCY_CONFLICT', 'VALIDATION']);

type FormReference = { id: string; companyId: string };
export type SubmitResult = { created: false } | { created: true; contactReused: boolean };

function submissionUtm({ source, medium, campaign, content, term }: PublicSubmission['utm']) {
  return { source: source ?? null, medium: medium ?? null, campaign: campaign ?? null, content: content ?? null, term: term ?? null };
}

function submissionHash(formId: string, input: PublicSubmission, fields: Parameters<typeof normalizedAnswers>[1]) {
  return commandHash({
    formId, formVersion: input.formVersion, answers: normalizedAnswers(input.answers, fields), consent: input.consent,
    ...(input.consentVersion === undefined ? {} : { consentVersion: input.consentVersion }),
    utm: submissionUtm(input.utm),
  });
}

function consentTerms(tradeName: string, privacyPolicyUrl: string | null) {
  return { text: consentText(tradeName), privacyPolicyUrl };
}

@Injectable()
export class FormSubmissionService {
  private readonly logger = new Logger(FormSubmissionService.name);

  constructor(
    @Inject(DatabaseService) private readonly database: DatabaseService,
    @Inject(LeadCaptureService) private readonly capture: LeadCaptureService,
    @Inject(RequestThrottleService) private readonly throttle: RequestThrottleService,
    @Inject(CompanyLogoService) private readonly logos: CompanyLogoService,
  ) {}

  /** R25 (Spec RLS 01): formulário não apagado pelo slug, no resolvedor DEFINER, antes de qualquer transação (contexto público vazio). */
  private async publicForm(slug: string): Promise<{ form_id: string; company_id: string } | undefined> {
    const [row] = await runWithContext({ kind: 'public', userId: null, companyIds: [] }, () =>
      this.database.db.execute<{ form_id: string; company_id: string }>(sql`select form_id, company_id from public.app_resolve_public_form(${slug})`));
    return row;
  }

  /** Spec RLS 04, R1b: o envio resolve o slug como antes da 04 (sem filtrar excluídos), pelo DEFINER e sem empresa no contexto. */
  private async submissionForm(slug: string): Promise<FormReference | undefined> {
    const [row] = await runWithContext({ kind: 'public', userId: null, companyIds: [] }, () =>
      this.database.db.execute<{ form_id: string; company_id: string }>(sql`select form_id, company_id from public.app_resolve_submission_form(${slug})`));
    return row && { id: row.form_id, companyId: row.company_id };
  }

  async view(slug: string) {
    if (!SLUG_PATTERN.test(slug)) throw formNotFound();
    const form = await this.publicForm(slug);
    if (!form) throw formNotFound();
    const [row] = await runWithContext(publicContext(form.company_id), () => this.database.db.select({
      slug: crmForms.slug, version: crmForms.version, status: crmForms.status, fields: crmForms.fields,
      publicTitle: crmForms.publicTitle, description: crmForms.description, privacyPolicyUrl: crmForms.privacyPolicyUrl,
      thankYouMessage: crmForms.thankYouMessage, tradeName: companies.tradeName,
      available: sql<boolean>`${companyOperational(companies.id)}`,
      hasLogo: sql<boolean>`${companyLogoFiles.id} is not null`,
    }).from(crmForms).innerJoin(companies, eq(companies.id, crmForms.companyId))
      .leftJoin(companyLogoFiles, publicLogoJoin)
      .where(and(eq(crmForms.slug, slug), isNull(crmForms.deletedAt))).limit(1));
    if (!row) throw formNotFound();
    const title = row.publicTitle ?? row.tradeName;
    const company = { tradeName: row.tradeName, logoUrl: row.hasLogo ? `/public/forms/${row.slug}/logo` : null };
    if (row.status !== 'ACTIVE') return { status: 'INACTIVE' as const, title, company };
    // Spec Planos RN-26: empresa sem acesso operacional não recebe respostas; o texto é o de indisponível, não o de desativado.
    if (!row.available) return { status: 'UNAVAILABLE' as const, title, company };

    const fields = formFieldsSchema.parse(row.fields).map((field) => 'system' in field ? { ...field, required: true as const } : field);
    const consent = consentTerms(row.tradeName, row.privacyPolicyUrl);
    return {
      status: 'ACTIVE' as const, version: row.version, title, description: row.description, fields, company,
      consentText: consent.text, privacyPolicyUrl: consent.privacyPolicyUrl, consentVersion: commandHash(consent),
      thankYouMessage: row.thankYouMessage ?? defaultThankYou(row.tradeName),
    };
  }

  async logo(slug: string) {
    if (!SLUG_PATTERN.test(slug)) throw formNotFound();
    const form = await this.publicForm(slug);
    if (!form) throw formNotFound();
    const [file] = await runWithContext(publicContext(form.company_id), () => this.database.db.select({
      bucket: companyLogoFiles.bucket, key: companyLogoFiles.thumbObjectKey, sizeBytes: companyLogoFiles.thumbSizeBytes,
    }).from(crmForms).innerJoin(companies, eq(companies.id, crmForms.companyId))
      .innerJoin(companyLogoFiles, publicLogoJoin)
      .where(and(eq(crmForms.slug, slug), isNull(crmForms.deletedAt))).limit(1));
    if (!file || file.sizeBytes === null) throw formNotFound();
    const body = await this.logos.readPublicThumbnail(file.bucket, file.key, file.sizeBytes);
    if (!body) throw formNotFound();
    return body;
  }

  async submit(slug: string, body: unknown, rawKey: unknown, ip: string): Promise<SubmitResult> {
    const input = parsePublic(publicSubmissionSchema, body);
    const key = parsePublic(submissionKey, rawKey).toLowerCase();
    await this.throttle.check(`form-submit:ip:${ip}`, 30, 900, 'form-submit:ip');
    if (!SLUG_PATTERN.test(slug)) throw formNotFound();
    // Spec RLS 04, R1b: slug pelo DEFINER, inclusive formulário excluído (o replay de envio aceito continua 200; envio novo dá 404 no submitInTx).
    const ref = await this.submissionForm(slug);
    if (!ref) throw formNotFound();
    await this.throttle.check(`form-submit:ip:${ip}:form:${ref.id}`, 10, 900, 'form-submit:ip-form');
    await this.throttle.check(`form-submit:form:${ref.id}`, 500, 3600, 'form-submit:form');
    if (input.website?.trim()) {
      this.logger.warn({ event: 'form_submission_honeypot', formId: ref.id });
      return { created: false };
    }

    // R25 (Spec RLS 01): a transação da captação roda no contexto público da empresa do formulário (origem: linha lida).
    const work = () => runWithContext(publicContext(ref.companyId), () => this.database.db.transaction((tx) => this.submitInTx(tx, ref, input, key)));
    try {
      const result = await work().catch((error: unknown) => {
        if (isUniqueViolation(error)) return work();
        throw error;
      });
      if (result.created) {
        this.logger.log({ event: 'form_submission_received', companyId: ref.companyId, formId: ref.id, contactReused: result.contactReused });
      }
      return result;
    } catch (error) {
      if (error instanceof HttpException && error.getStatus() < 500) {
        const response = error.getResponse();
        const code = typeof response === 'object' && 'code' in response ? response.code : undefined;
        const reason = typeof code === 'string' && rejectedCodes.has(code) ? code : error.getStatus();
        this.logger.log({ event: 'form_submission_rejected', formId: ref.id, reason });
      }
      throw error;
    }
  }

  /** Comando → formulário → match → funil → contato. Os dois últimos locks pertencem à captação. */
  private async submitInTx(tx: CrmTx, ref: FormReference, input: PublicSubmission, key: string): Promise<SubmitResult> {
    const namespace = `form:${ref.id}`;
    await lockKeys(tx, [`crm:command:${ref.companyId}:${namespace}:${key}`]);
    const [previous] = await tx.select({ requestHash: crmLeadEntries.requestHash, formResponse: crmLeadEntries.formResponse })
      .from(crmLeadEntries).where(and(eq(crmLeadEntries.companyId, ref.companyId), eq(crmLeadEntries.commandNamespace, namespace), eq(crmLeadEntries.idempotencyKey, key)))
      .limit(1);
    if (previous) {
      const hash = submissionHash(ref.id, input, originalAnswerFields(previous.formResponse));
      if (previous.requestHash !== hash) throw conflict();
      return { created: false };
    }

    const [row] = await tx.select({ form: crmForms, tradeName: companies.tradeName, available: sql<boolean>`${companyOperational(companies.id)}` })
      .from(crmForms).innerJoin(companies, eq(companies.id, crmForms.companyId))
      .where(eq(crmForms.id, ref.id)).for('share', { of: crmForms }).limit(1);
    if (!row || row.form.deletedAt) throw formNotFound();
    if (row.form.status !== 'ACTIVE') throw formInactive();
    if (!row.available) throw formUnavailable();
    if (row.form.version !== input.formVersion) throw formChanged();
    const consent = consentTerms(row.tradeName, row.form.privacyPolicyUrl);
    if (input.consentVersion !== commandHash(consent)) throw formChanged();

    const { profile, answers } = buildFormResponse(formFieldsSchema.parse(row.form.fields), input.answers);
    const hash = submissionHash(ref.id, input, answers);
    const candidateContactId = await this.matchContact(tx, ref.companyId, profile);
    const { source, medium, campaign, content, term } = submissionUtm(input.utm);
    const result = await this.capture.captureFormInTx(tx, {
      companyId: ref.companyId, formId: ref.id, formName: row.form.name, candidateContactId, profile,
      utm: { utmSource: source, utmMedium: medium, utmCampaign: campaign, utmContent: content, utmTerm: term },
      formResponse: {
        formVersion: row.form.version, answers,
        consent: { ...consent, acceptedAt: new Date().toISOString() },
      },
      key, hash,
    });
    return { created: true, contactReused: result.contactReused };
  }

  private async matchContact(tx: CrmTx, companyId: string, profile: SubmittedProfile) {
    await lockKeys(tx, [
      `crm:contact-match:${companyId}:phone:${profile.phoneKey}`, `crm:contact-match:${companyId}:email:${profile.email}`,
    ]);
    const rows = await tx.select({ id: crmContacts.id }).from(crmContacts).where(and(
      eq(crmContacts.companyId, companyId), isNull(crmContacts.archivedAt),
      or(eq(crmContacts.phoneKey, profile.phoneKey), eq(crmContacts.email, profile.email)),
    )).limit(2);
    return rows.length === 1 ? rows[0].id : undefined;
  }
}
