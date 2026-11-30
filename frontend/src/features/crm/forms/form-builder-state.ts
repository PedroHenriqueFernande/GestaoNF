import type { CrmForm, CrmFormInput, CustomFormField, FormFieldDef, FormFieldKind } from '../../../api/client';

export const MAX_CUSTOM_FIELDS = 30;
export const MAX_OPTIONS = 50;
export const FIXED_FIELD_COUNT = 3;
export const isChoice = (kind: FormFieldKind) => kind === 'SELECT' || kind === 'MULTI_SELECT';
export const KIND_LABELS: Record<FormFieldKind, string> = {
  SHORT_TEXT: 'Texto curto', LONG_TEXT: 'Texto longo', EMAIL: 'E-mail', PHONE: 'Telefone/WhatsApp',
  NUMBER: 'Número', DATE: 'Data', SELECT: 'Lista suspensa', MULTI_SELECT: 'Múltipla escolha',
};
export const FIELD_KINDS = Object.keys(KIND_LABELS).filter(isFieldKind);

export function isFieldKind(value: string): value is FormFieldKind {
  return Object.hasOwn(KIND_LABELS, value);
}

const SYSTEM: FormFieldDef[] = [
  { id: 'name', system: true, label: 'Nome' },
  { id: 'phone', system: true, label: 'Telefone/WhatsApp' },
  { id: 'email', system: true, label: 'E-mail' },
];

type TextKey = 'name' | 'publicTitle' | 'description' | 'thankYouMessage' | 'privacyPolicyUrl';
export type Draft = Record<TextKey, string> & { slug: string; slugTouched: boolean; fields: FormFieldDef[] };
export type DraftAction =
  | { type: 'reset'; draft: Draft }
  | { type: 'text'; key: TextKey; value: string }
  | { type: 'slug'; value: string }
  | { type: 'slugBlur' }
  | { type: 'fieldText'; id: string; key: 'label'; value: string }
  | { type: 'required'; id: string; value: boolean }
  | { type: 'kind'; id: string; kind: FormFieldKind; optionId: string }
  | { type: 'add'; kind: FormFieldKind; id: string; optionId: string }
  | { type: 'remove'; id: string }
  | { type: 'move'; id: string; delta: -1 | 1 }
  | { type: 'addOption'; fieldId: string; id: string }
  | { type: 'optionLabel'; fieldId: string; id: string; value: string }
  | { type: 'removeOption'; fieldId: string; id: string }
  | { type: 'moveOption'; fieldId: string; id: string; delta: -1 | 1 };

export function initialDraft(form?: CrmForm): Draft {
  return {
    name: form?.name ?? '', slug: form?.slug ?? '', slugTouched: Boolean(form),
    publicTitle: form?.publicTitle ?? '', description: form?.description ?? '',
    thankYouMessage: form?.thankYouMessage ?? '', privacyPolicyUrl: form?.privacyPolicyUrl ?? '', fields: form?.fields ?? SYSTEM,
  };
}

function swap<T>(list: T[], from: number, to: number): T[] {
  if (from < 0 || to < 0 || to >= list.length) return list;
  const ordered = [...list];
  [ordered[from], ordered[to]] = [ordered[to], ordered[from]];
  return ordered;
}

function editCustom(state: Draft, id: string, edit: (field: CustomFormField) => CustomFormField): Draft {
  return { ...state, fields: state.fields.map((field) => field.id === id && !('system' in field) ? edit(field) : field) };
}

const optionKey = (label: string) => label.trim().toLocaleLowerCase('pt-BR');

export function draftReducer(state: Draft, action: DraftAction): Draft {
  switch (action.type) {
    case 'reset': return action.draft;
    case 'text': return { ...state, [action.key]: action.value };
    case 'slug': return { ...state, slug: action.value.toLowerCase(), slugTouched: true };
    case 'slugBlur': return state.slugTouched && !state.slug.trim() ? { ...state, slug: '', slugTouched: false } : state;
    case 'fieldText':
      return { ...state, fields: state.fields.map((field) => {
        if (field.id !== action.id) return field;
        return { ...field, label: action.value };
      }) };
    case 'required': return editCustom(state, action.id, (field) => ({ ...field, required: action.value }));
    case 'kind': return editCustom(state, action.id, (field) => ({
      ...field, kind: action.kind,
      options: isChoice(action.kind) ? field.options ?? [{ id: action.optionId, label: 'Opção 1' }] : undefined,
    }));
    case 'add': {
      if (state.fields.length >= FIXED_FIELD_COUNT + MAX_CUSTOM_FIELDS) return state;
      const field: CustomFormField = { id: action.id, kind: action.kind, label: KIND_LABELS[action.kind], required: false };
      if (isChoice(action.kind)) field.options = [{ id: action.optionId, label: 'Opção 1' }];
      return { ...state, fields: [...state.fields, field] };
    }
    case 'remove': return { ...state, fields: state.fields.filter((field) => 'system' in field || field.id !== action.id) };
    case 'move': {
      const index = state.fields.findIndex((field) => field.id === action.id);
      const next = index + action.delta;
      if (index < FIXED_FIELD_COUNT || next < FIXED_FIELD_COUNT) return state;
      return { ...state, fields: swap(state.fields, index, next) };
    }
    case 'addOption': return editCustom(state, action.fieldId, (field) => {
      if (!field.options || field.options.length >= MAX_OPTIONS) return field;
      const labels = new Set(field.options.map(({ label }) => optionKey(label)));
      let number = field.options.length + 1;
      while (labels.has(optionKey(`Opção ${number}`))) number++;
      return { ...field, options: [...field.options, { id: action.id, label: `Opção ${number}` }] };
    });
    case 'optionLabel': return editCustom(state, action.fieldId, (field) => ({
      ...field, options: field.options?.map((option) => option.id === action.id ? { ...option, label: action.value } : option),
    }));
    case 'removeOption': return editCustom(state, action.fieldId, (field) => field.options && field.options.length > 1
      ? { ...field, options: field.options.filter((option) => option.id !== action.id) } : field);
    case 'moveOption': return editCustom(state, action.fieldId, (field) => {
      if (!field.options) return field;
      const index = field.options.findIndex((option) => option.id === action.id);
      return { ...field, options: swap(field.options, index, index + action.delta) };
    });
  }
}

const orNull = (value: string) => value.trim() || null;

export function privacyLink(value: string): string | null {
  const url = value.trim();
  if (!/^https:\/\/\S+$/.test(url)) return null;
  try { return new URL(url).protocol === 'https:' ? url : null; } catch { return null; }
}

export function toInput(draft: Draft, displayedSlug: string, saved: boolean): CrmFormInput {
  return {
    name: draft.name.trim(), publicTitle: orNull(draft.publicTitle), description: orNull(draft.description),
    thankYouMessage: orNull(draft.thankYouMessage), privacyPolicyUrl: orNull(draft.privacyPolicyUrl), fields: draft.fields,
    ...(saved ? {} : { slug: displayedSlug }),
  };
}

export function draftProblems(draft: Draft): string[] {
  const problems: string[] = [];
  if (!draft.name.trim()) problems.push('Informe o nome do formulário.');
  if (draft.privacyPolicyUrl.trim() && !privacyLink(draft.privacyPolicyUrl)) problems.push('Informe um endereço de política de privacidade que comece com https://.');
  draft.fields.forEach((field, index) => {
    const name = field.label.trim() || `campo ${index + 1}`;
    if (!field.label.trim()) problems.push(`Informe o título do campo ${index + 1}.`);
    if ('system' in field || !field.options) return;
    const labels = field.options.map(({ label }) => optionKey(label));
    if (labels.some((label) => !label)) problems.push(`Preencha as opções de “${name}”.`);
    else if (new Set(labels).size !== labels.length) problems.push(`Use opções diferentes em “${name}”.`);
  });
  return problems;
}
