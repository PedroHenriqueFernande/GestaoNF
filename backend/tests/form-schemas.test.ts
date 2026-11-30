import { describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import {
  RESERVED_FORM_SLUGS, consentText, createFormSchema, defaultThankYou, formFieldsSchema, slugify, updateFormSchema, withSuffix,
} from '../src/crm/form.schemas.js';

const fixed = [
  { id: 'name', system: true, label: 'Nome' },
  { id: 'phone', system: true, label: 'Telefone/WhatsApp' },
  { id: 'email', system: true, label: 'E-mail' },
];
const custom = (overrides: Record<string, unknown> = {}) => ({
  id: randomUUID(), kind: 'SHORT_TEXT', label: 'Empresa', required: false, ...overrides,
});
const options = (n: number) => Array.from({ length: n }, (_, index) => ({ id: randomUUID(), label: `Opção ${index}` }));

describe('slug do formulário', () => {
  it('normaliza acentos, símbolos e hífens', () => {
    expect(slugify('  Orçamento — Black Friday!! 2026 ')).toBe('orcamento-black-friday-2026');
  });
  it('usa formulario como base quando a normalização resulta em menos de três caracteres', () => {
    expect(slugify('Ó')).toBe('formulario');
    expect(slugify('🙂')).toBe('formulario');
  });
  it('corta em 60 caracteres e remove o hífen da ponta', () => {
    expect(slugify(`${'a'.repeat(59)} b`)).toBe('a'.repeat(59));
  });
  it('mantém o sufixo dentro de 60 caracteres', () => {
    expect(withSuffix('x'.repeat(60), 2)).toBe(`${'x'.repeat(58)}-2`);
    expect(withSuffix('orcamento', 3)).toBe('orcamento-3');
  });
  it('reserva f e formularios', () => {
    expect(RESERVED_FORM_SLUGS.has('f')).toBe(true);
    expect(RESERVED_FORM_SLUGS.has('formularios')).toBe(true);
  });
});

describe('definição dos campos', () => {
  it('aceita os três fixos no topo e campos adicionais válidos', () => {
    expect(formFieldsSchema.safeParse([...fixed, custom(), custom({ kind: 'SELECT', options: options(2) })]).success).toBe(true);
  });
  it('recusa texto de ajuda nos campos fixos e adicionais', () => {
    expect(formFieldsSchema.safeParse([{ ...fixed[0], help: 'x' }, fixed[1], fixed[2]]).success).toBe(false);
    expect(formFieldsSchema.safeParse([...fixed, custom({ help: 'x' })]).success).toBe(false);
  });
  it('recusa campos fixos fora de ordem ou ausentes', () => {
    expect(formFieldsSchema.safeParse([fixed[1], fixed[0], fixed[2]]).success).toBe(false);
    expect(formFieldsSchema.safeParse(fixed.slice(0, 2)).success).toBe(false);
  });
  it('recusa mais de 30 campos adicionais ou mais de 50 opções', () => {
    expect(formFieldsSchema.safeParse([...fixed, ...Array.from({ length: 31 }, () => custom())]).success).toBe(false);
    expect(formFieldsSchema.safeParse([...fixed, custom({ kind: 'MULTI_SELECT', options: options(51) })]).success).toBe(false);
  });
  it('exige opções nos tipos de escolha, com rótulos e identificadores distintos', () => {
    expect(formFieldsSchema.safeParse([...fixed, custom({ kind: 'SELECT' })]).success).toBe(false);
    expect(formFieldsSchema.safeParse([...fixed, custom({ options: options(1) })]).success).toBe(false);
    const repeatedLabels = [{ id: randomUUID(), label: 'Sim' }, { id: randomUUID(), label: 'sim' }];
    expect(formFieldsSchema.safeParse([...fixed, custom({ kind: 'SELECT', options: repeatedLabels })]).success).toBe(false);
    const id = randomUUID();
    const repeatedIds = [{ id, label: 'Sim' }, { id, label: 'Não' }];
    expect(formFieldsSchema.safeParse([...fixed, custom({ kind: 'SELECT', options: repeatedIds })]).success).toBe(false);
  });
  it('recusa identificadores de campo repetidos', () => {
    const field = custom();
    expect(formFieldsSchema.safeParse([...fixed, field, field]).success).toBe(false);
  });
});

describe('schemas da API de formulários', () => {
  it('aceita a criação sem slug e textos opcionais', () => {
    expect(createFormSchema.safeParse({ name: 'Campanha', fields: fixed }).success).toBe(true);
  });
  it('só aceita URL de política válida com https', () => {
    const data = { name: 'Campanha', fields: fixed };
    expect(createFormSchema.safeParse({ ...data, privacyPolicyUrl: 'https://example.test/politica' }).success).toBe(true);
    expect(createFormSchema.safeParse({ ...data, privacyPolicyUrl: 'http://example.test' }).success).toBe(false);
    expect(createFormSchema.safeParse({ ...data, privacyPolicyUrl: 'https://#' }).success).toBe(false);
  });
  it('recusa slug e exige pelo menos um campo de alteração no PATCH', () => {
    expect(updateFormSchema.safeParse({ expectedVersion: 1, slug: 'novo' }).success).toBe(false);
    expect(updateFormSchema.safeParse({ expectedVersion: 1 }).success).toBe(false);
  });
});

describe('textos padrão', () => {
  it('usa o nome fantasia no consentimento e no agradecimento', () => {
    expect(consentText('Acme')).toBe('Concordo que a Acme use meus dados para entrar em contato sobre este pedido.');
    expect(defaultThankYou('Acme')).toBe('Recebemos seus dados! Em breve a Acme entrará em contato.');
  });
});
