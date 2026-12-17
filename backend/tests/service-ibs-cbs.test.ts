import { describe, expect, it } from 'vitest';
import { resolveServiceIbsCbs } from '../src/services/service-ibs-cbs.js';
import { createServiceSchema, updateServiceSchema } from '../src/services/services.schemas.js';

const UNIQUE = { nationalTaxCode: '170101', nbsCode: '110014000' };
const MULTI = { nationalTaxCode: '010101', nbsCode: '115029000' };
const AUTO = { operationIndicatorCode: '100301', ibsCbsClassCode: '000001', ibsCbsSource: 'AUTO' as const };
const MANUAL = { operationIndicatorCode: '100301', ibsCbsClassCode: '200052', ibsCbsSource: 'MANUAL' as const };
const EMPTY = { operationIndicatorCode: null, ibsCbsClassCode: null, ibsCbsSource: null };

describe('resolveServiceIbsCbs', () => {
  it('par informado vira MANUAL', () => expect(resolveServiceIbsCbs(null, { ...MULTI, operationIndicatorCode: '100301', ibsCbsClassCode: '200043' })).toEqual({ operationIndicatorCode: '100301', ibsCbsClassCode: '200043', ibsCbsSource: 'MANUAL' }));
  it('criação com combinação única vira AUTO', () => expect(resolveServiceIbsCbs(null, UNIQUE)).toEqual(AUTO));
  it('criação sem combinação única fica pendente', () => expect(resolveServiceIbsCbs(null, MULTI)).toEqual(EMPTY));
  it('serviço pendente salvo sem mudar códigos recebe AUTO', () => expect(resolveServiceIbsCbs({ ...UNIQUE, ...EMPTY }, {})).toEqual(AUTO));
  it('AUTO sem mudança de códigos não muda', () => expect(resolveServiceIbsCbs({ ...UNIQUE, ...AUTO }, {})).toEqual({}));
  it('AUTO com códigos trocados recalcula e limpa', () => expect(resolveServiceIbsCbs({ ...UNIQUE, ...AUTO }, MULTI)).toEqual(EMPTY));
  it('MANUAL nunca muda sozinho', () => expect(resolveServiceIbsCbs({ ...UNIQUE, ...MANUAL }, { nbsCode: '115029000' })).toEqual({}));
  it('par nulo explícito aplica D4', () => expect(resolveServiceIbsCbs({ ...UNIQUE, ...MANUAL }, { operationIndicatorCode: null, ibsCbsClassCode: null })).toEqual(AUTO));
  it('sem NBS fica pendente', () => expect(resolveServiceIbsCbs(null, { nationalTaxCode: '170101' })).toEqual(EMPTY));
});

const issuesOf = (r: { error?: { issues: Array<{ message: string; path: PropertyKey[] }> } }) => r.error?.issues.map(i => `${i.path.join('.')}:${i.message}`) ?? [];
const PAIR = 'ibsCbsClassCode:Informe o código indicador da operação e a classificação do IBS/CBS juntos.';
describe('schemas do serviço', () => {
  it('par incompleto', () => {
    expect(issuesOf(createServiceSchema.safeParse({ name: 'A', operationIndicatorCode: '100301' }))).toContain(PAIR);
    expect(issuesOf(updateServiceSchema.safeParse({ ibsCbsClassCode: '000001' }))).toContain(PAIR);
    // meio par nulo: antes passava e virava erro 500 no CHECK do banco
    expect(issuesOf(updateServiceSchema.safeParse({ ibsCbsClassCode: null }))).toContain(PAIR);
    expect(issuesOf(updateServiceSchema.safeParse({ operationIndicatorCode: null }))).toContain(PAIR);
    expect(issuesOf(createServiceSchema.safeParse({ name: 'A', operationIndicatorCode: null }))).toContain(PAIR);
  });
  it('códigos não aceitos', () => {
    expect(issuesOf(createServiceSchema.safeParse({ name: 'A', operationIndicatorCode: '010101', ibsCbsClassCode: '000001' })))
      .toContain('operationIndicatorCode:O código indicador da operação informado não é aceito nesta versão do GestãoNF.');
    expect(issuesOf(createServiceSchema.safeParse({ name: 'A', operationIndicatorCode: '100301', ibsCbsClassCode: '400001' })))
      .toContain('ibsCbsClassCode:A classificação do IBS/CBS informada não é aceita nesta versão do GestãoNF.');
  });
  it('combinação fora do Anexo VIII é aceita no cadastro (D14); par nulo também', () => {
    expect(createServiceSchema.safeParse({ name: 'A', nationalTaxCode: '170101', nbsCode: '110014000', operationIndicatorCode: '100301', ibsCbsClassCode: '200052' }).success).toBe(true);
    expect(updateServiceSchema.safeParse({ operationIndicatorCode: null, ibsCbsClassCode: null }).success).toBe(true);
  });
});
