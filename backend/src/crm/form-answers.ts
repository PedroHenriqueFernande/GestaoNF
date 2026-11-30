import { BadRequestException } from '@nestjs/common';
import { z } from 'zod';
import { phoneKey } from './crm-normalization.js';
import { dateSchema } from './crm.schemas.js';
import { FIELD_KINDS, type CustomFormField, type FormFields } from './form.schemas.js';

type Issue = { path: string; message: string };
const invalid = (errors: Issue[]) => new BadRequestException({ statusCode: 400, code: 'VALIDATION', message: 'Dados inválidos', errors });

export function parsePublic<T extends z.ZodType>(schema: T, input: unknown): z.output<T> {
  const result = schema.safeParse(input);
  if (!result.success) throw invalid(result.error.issues.map((issue) => ({ path: issue.path.join('.'), message: issue.message })));
  return result.data;
}

const utm = z.string().trim().max(200).transform((value) => value || null).nullable().optional();
const answerInput = z.union([z.string().max(10_000), z.array(z.string().max(64)).max(50), z.null()]);
export const publicSubmissionSchema = z.strictObject({
  formVersion: z.number().int().min(1),
  answers: z.record(z.string().max(64), answerInput),
  consent: z.literal(true, { error: 'Marque a caixa para enviar.' }),
  consentVersion: z.string().regex(/^[a-f0-9]{64}$/).optional(),
  utm: z.strictObject({ source: utm, medium: utm, campaign: utm, content: utm, term: utm }).default({}),
  website: z.string().max(10_000).optional(),
});

type AnswerInput = z.output<typeof answerInput>;
export type PublicSubmission = z.output<typeof publicSubmissionSchema>;
type Choice = { optionId: string; label: string };
export type AnswerValue = string | Choice | Choice[] | null;
const answerKindSchema = z.enum([...FIELD_KINDS, 'NAME']);
type AnswerKind = z.output<typeof answerKindSchema>;
type AnswerField = { fieldId: string; kind: AnswerKind };
export type SnapshotAnswer = AnswerField & { label: string; value: AnswerValue };
export type SubmittedProfile = { name: string; email: string; phone: string; phoneKey: string };

const storedResponse = z.object({ answers: z.array(z.object({ fieldId: z.string(), kind: answerKindSchema })) });
const email = z.email().max(254);
const BRAZILIAN_PHONE = /^55[1-9][0-9]{9,10}$/;
const NUMBER = /^-?\d{1,15}(\.\d{1,6})?$/;
const MAX_TEXT = { NAME: 200, SHORT_TEXT: 300, LONG_TEXT: 3000 } as const;
const SYSTEM_KINDS = { name: 'NAME', phone: 'PHONE', email: 'EMAIL' } as const;

function normalizeAnswer(kind: AnswerKind, value: AnswerInput | undefined): AnswerInput {
  if (value == null || (Array.isArray(value) && !value.length)) return null;
  if (typeof value !== 'string') return value;
  const text = value.trim();
  if (!text) return null;
  if (kind === 'EMAIL') return text.toLowerCase();
  if (kind === 'NUMBER') return text.replace(',', '.');
  if (kind === 'SELECT' || kind === 'MULTI_SELECT') return value;
  return text;
}

/** A chave original usa a versão persistida, inclusive depois da edição ou exclusão do formulário. */
export function originalAnswerFields(response: unknown): AnswerField[] {
  return storedResponse.parse(response).answers;
}

export function normalizedAnswers(raw: Record<string, AnswerInput>, fields: readonly AnswerField[]) {
  const kinds = new Map(fields.map(({ fieldId, kind }) => [fieldId, kind]));
  return Object.fromEntries([...new Set([...kinds.keys(), ...Object.keys(raw)])].map((id) => {
    const kind = kinds.get(id);
    return [id, kind ? normalizeAnswer(kind, raw[id]) : raw[id]];
  }));
}

function parseValue(kind: AnswerKind, field: Pick<CustomFormField, 'options'>, raw: Exclude<AnswerInput, null>):
  { value: AnswerValue; phoneKey?: string } | { error: string } {
  switch (kind) {
    case 'NAME': case 'SHORT_TEXT': case 'LONG_TEXT':
      if (typeof raw !== 'string') return { error: 'Resposta inválida.' };
      return raw.length > MAX_TEXT[kind] ? { error: 'Texto muito longo.' } : { value: raw };
    case 'EMAIL': {
      const result = email.safeParse(raw);
      return result.success ? { value: result.data } : { error: 'Informe um e-mail válido.' };
    }
    case 'PHONE': {
      if (typeof raw === 'string' && raw.length <= 64) {
        const key = phoneKey(raw);
        if (key && (!key.startsWith('55') || BRAZILIAN_PHONE.test(key))) return { value: raw, phoneKey: key };
      }
      return { error: 'Informe o telefone com DDD.' };
    }
    case 'NUMBER':
      return typeof raw === 'string' && NUMBER.test(raw) ? { value: raw } : { error: 'Informe um número válido.' };
    case 'DATE': {
      const result = dateSchema.safeParse(raw);
      return result.success ? { value: result.data } : { error: 'Informe uma data válida.' };
    }
    case 'SELECT': {
      const option = field.options?.find(({ id }) => id === raw);
      return option ? { value: { optionId: option.id, label: option.label } } : { error: 'Escolha uma opção válida.' };
    }
    case 'MULTI_SELECT': {
      const invalidChoice = { error: 'Escolha uma opção válida.' };
      if (!Array.isArray(raw) || new Set(raw).size !== raw.length) return invalidChoice;
      const options: Choice[] = [];
      for (const selected of raw) {
        const option = field.options?.find(({ id }) => id === selected);
        if (!option) return invalidChoice;
        options.push({ optionId: option.id, label: option.label });
      }
      return { value: options };
    }
  }
}

export function buildFormResponse(fields: FormFields, raw: Record<string, AnswerInput>) {
  const errors: Issue[] = [];
  const known = new Set<string>(fields.map(({ id }) => id));
  for (const id of Object.keys(raw)) {
    if (!known.has(id)) errors.push({ path: `answers.${id}`, message: 'Campo desconhecido.' });
  }
  const answers: SnapshotAnswer[] = [];
  const profile: SubmittedProfile = { name: '', email: '', phone: '', phoneKey: '' };
  for (const field of fields) {
    const kind = 'system' in field ? SYSTEM_KINDS[field.id] : field.kind;
    const path = `answers.${field.id}`;
    const base = { fieldId: field.id, label: field.label, kind };
    const value = normalizeAnswer(kind, raw[field.id]);
    if (value === null) {
      if ('system' in field || field.required) errors.push({ path, message: 'Preencha este campo.' });
      answers.push({ ...base, value });
      continue;
    }
    const parsed = parseValue(kind, 'system' in field ? {} : field, value);
    if ('error' in parsed) {
      errors.push({ path, message: parsed.error });
      continue;
    }
    answers.push({ ...base, value: parsed.value });
    if (typeof parsed.value !== 'string') continue;
    if (field.id === 'name') profile.name = parsed.value;
    if (field.id === 'email') profile.email = parsed.value;
    if (field.id === 'phone' && parsed.phoneKey) {
      profile.phone = parsed.value;
      profile.phoneKey = parsed.phoneKey;
    }
  }
  if (errors.length) throw invalid(errors);
  return { profile, answers };
}
