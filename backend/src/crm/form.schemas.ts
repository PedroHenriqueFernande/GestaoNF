import { z } from 'zod';
import { pageFields } from './crm.schemas.js';
import { scopeQueryFields } from '../auth/company-scope.guard.js';

export const FIELD_KINDS = ['SHORT_TEXT', 'LONG_TEXT', 'EMAIL', 'PHONE', 'NUMBER', 'DATE', 'SELECT', 'MULTI_SELECT'] as const;
export const SYSTEM_FIELD_IDS = ['name', 'phone', 'email'] as const;
export const MAX_CUSTOM_FIELDS = 30;
export const MAX_OPTIONS = 50;
export const SLUG_PATTERN = /^[a-z0-9][a-z0-9-]{1,58}[a-z0-9]$/;
export const RESERVED_FORM_SLUGS: ReadonlySet<string> = new Set([
  'f', 'api', 'app', 'admin', 'www', 'static', 'assets', 'public', 'gestaonf',
  'formulario', 'formularios', 'novo', 'nova', 'editar', 'login', 'entrar', 'cadastro', 'suporte', 'ajuda', 'termos', 'privacidade',
]);

export function slugify(source: string) {
  const slug = source.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase()
    .replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60).replace(/-+$/g, '');
  return slug.length >= 3 ? slug : 'formulario';
}

export function withSuffix(base: string, number: number) {
  const suffix = `-${number}`;
  return `${base.slice(0, 60 - suffix.length).replace(/-+$/g, '')}${suffix}`;
}

export const consentText = (tradeName: string) => `Concordo que a ${tradeName} use meus dados para entrar em contato sobre este pedido.`;
export const defaultThankYou = (tradeName: string) => `Recebemos seus dados! Em breve a ${tradeName} entrará em contato.`;

const label = z.string().trim().min(1, 'Informe o título do campo.').max(200);
const optionalText = (max: number) => z.string().trim().max(max).transform((value) => value || null).nullable().optional();
const systemField = <T extends typeof SYSTEM_FIELD_IDS[number]>(id: T) => z.strictObject({
  id: z.literal(id), system: z.literal(true), label,
});
const option = z.strictObject({ id: z.uuid(), label: z.string().trim().min(1, 'Informe a opção.').max(120) });

export const customFieldSchema = z.strictObject({
  id: z.uuid(), kind: z.enum(FIELD_KINDS), label, required: z.boolean(),
  options: z.array(option).min(1, 'Adicione ao menos uma opção.').max(MAX_OPTIONS, `Até ${MAX_OPTIONS} opções.`).optional(),
}).superRefine((field, ctx) => {
  const choice = field.kind === 'SELECT' || field.kind === 'MULTI_SELECT';
  if (choice && !field.options) ctx.addIssue({ code: 'custom', path: ['options'], message: 'Adicione ao menos uma opção.' });
  if (!choice && field.options) ctx.addIssue({ code: 'custom', path: ['options'], message: 'Opções só valem para lista suspensa ou múltipla escolha.' });
  const options = field.options ?? [];
  const labels = options.map(({ label }) => label.toLocaleLowerCase('pt-BR'));
  if (new Set(labels).size !== options.length) ctx.addIssue({ code: 'custom', path: ['options'], message: 'Há opções repetidas.' });
  if (new Set(options.map(({ id }) => id)).size !== options.length) {
    ctx.addIssue({ code: 'custom', path: ['options'], message: 'Opções com identificador repetido.' });
  }
});

export const formFieldsSchema = z.tuple([systemField('name'), systemField('phone'), systemField('email')], customFieldSchema)
  .refine((fields) => fields.length <= SYSTEM_FIELD_IDS.length + MAX_CUSTOM_FIELDS, `Até ${MAX_CUSTOM_FIELDS} campos adicionais.`)
  .refine((fields) => new Set(fields.map(({ id }) => id)).size === fields.length, 'Campos com identificador repetido.');
export type FormFields = z.output<typeof formFieldsSchema>;
export type FormField = FormFields[number];
export type CustomFormField = z.output<typeof customFieldSchema>;

const slugSchema = z.string().trim().toLowerCase().regex(SLUG_PATTERN, 'Use de 3 a 60 caracteres: letras minúsculas, números e hífen.');
const privacyUrl = z.string().trim().max(500)
  .refine((value) => value === '' || (/^https:\/\/\S+$/.test(value) && URL.canParse(value)), 'Use um endereço que comece com https://')
  .transform((value) => value || null).nullable().optional();
const content = {
  name: z.string().trim().min(1, 'Informe o nome do formulário.').max(200),
  publicTitle: optionalText(200), description: optionalText(1000), fields: formFieldsSchema,
  thankYouMessage: optionalText(500), privacyPolicyUrl: privacyUrl,
};
const version = z.number().int().min(1);

export const createFormSchema = z.strictObject({ ...content, slug: slugSchema.optional() });
export const updateFormSchema = z.strictObject({
  expectedVersion: version,
  ...z.object(content).partial().shape,
  status: z.enum(['ACTIVE', 'INACTIVE']).optional(),
}).refine((value) => Object.keys(value).some((key) => key !== 'expectedVersion'), 'Informe ao menos um campo');
export const formVersionSchema = z.strictObject({ expectedVersion: version });
export const formListSchema = z.strictObject({
  ...pageFields,
  search: z.string().trim().min(1).max(200).optional(),
  status: z.enum(['ACTIVE', 'INACTIVE', 'ALL']).default('ALL'),
});
export const formListOverviewSchema = formListSchema.extend(scopeQueryFields);
export const slugSuggestionSchema = z.strictObject({ source: z.string().trim().min(1).max(200) });

export type CreateForm = z.output<typeof createFormSchema>;
export type UpdateForm = z.output<typeof updateFormSchema>;
export type FormListInput = z.output<typeof formListSchema>;
