import { BadRequestException } from '@nestjs/common';
import { describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { buildFormResponse, parsePublic, publicSubmissionSchema } from '../src/crm/form-answers.js';
import { formFieldsSchema } from '../src/crm/form.schemas.js';

const opt = [{ id: randomUUID(), label: 'Sim' }, { id: randomUUID(), label: 'Talvez' }];
const ids = { text: randomUUID(), long: randomUUID(), num: randomUUID(), date: randomUUID(), tel: randomUUID(), sel: randomUUID(), multi: randomUUID() };
const fields = formFieldsSchema.parse([
  { id: 'name', system: true, label: 'Nome' }, { id: 'phone', system: true, label: 'Telefone' }, { id: 'email', system: true, label: 'E-mail' },
  { id: ids.text, kind: 'SHORT_TEXT', label: 'Empresa', required: false }, { id: ids.long, kind: 'LONG_TEXT', label: 'Mensagem', required: false },
  { id: ids.num, kind: 'NUMBER', label: 'Funcionarios', required: false }, { id: ids.date, kind: 'DATE', label: 'Data', required: false },
  { id: ids.tel, kind: 'PHONE', label: 'Fixo', required: false },
  { id: ids.sel, kind: 'SELECT', label: 'Plano', required: true, options: opt },
  { id: ids.multi, kind: 'MULTI_SELECT', label: 'Interesses', required: false, options: opt },
]);
const base = { name: ' Lia ', phone: '(11) 98888-1111', email: ' LIA@X.COM ', [ids.sel]: opt[0].id };
function issues(fn: () => unknown) {
  try {
    fn();
    return [];
  } catch (error) {
    if (!(error instanceof BadRequestException)) throw error;
    const response = error.getResponse();
    if (typeof response !== 'object' || !('errors' in response)) throw error;
    expect(response).toMatchObject({ statusCode: 400, code: 'VALIDATION' });
    return response.errors;
  }
}

describe('buildFormResponse (Spec §6.2)', () => {
  it('normaliza o perfil e monta o snapshot na ordem do formulário', () => {
    const r = buildFormResponse(fields, { ...base, [ids.num]: '1234,5', [ids.multi]: [opt[1].id] });
    expect(r.profile).toEqual({ name: 'Lia', email: 'lia@x.com', phone: '(11) 98888-1111', phoneKey: '5511988881111' });
    expect(r.answers.map(a => a.fieldId)).toEqual(fields.map(f => f.id));
    const v = (id: string) => r.answers.find(a => a.fieldId === id)?.value;
    expect(v(ids.sel)).toEqual({ optionId: opt[0].id, label: 'Sim' });
    expect(v(ids.multi)).toEqual([{ optionId: opt[1].id, label: 'Talvez' }]);
    expect(v(ids.num)).toBe('1234.5');
    expect(v(ids.text)).toBeNull();
  });
  it.each([
    ['telefone sem DDD', { phone: '98888-1111' }, 'answers.phone', 'Informe o telefone com DDD.'],
    ['e-mail inválido', { email: 'x@' }, 'answers.email', 'Informe um e-mail válido.'],
    ['obrigatório vazio', { [ids.sel]: '' }, 'answers.' + ids.sel, 'Preencha este campo.'],
    ['nome vazio', { name: '  ' }, 'answers.name', 'Preencha este campo.'],
    ['número inválido', { [ids.num]: '12a' }, 'answers.' + ids.num, 'Informe um número válido.'],
    ['data inválida', { [ids.date]: '2026-02-30' }, 'answers.' + ids.date, 'Informe uma data válida.'],
    ['opção inexistente', { [ids.sel]: randomUUID() }, 'answers.' + ids.sel, 'Escolha uma opção válida.'],
    ['múltipla repetida', { [ids.multi]: [opt[0].id, opt[0].id] }, 'answers.' + ids.multi, 'Escolha uma opção válida.'],
    ['texto curto acima de 300', { [ids.text]: 'x'.repeat(301) }, 'answers.' + ids.text, 'Texto muito longo.'],
    ['texto longo acima de 3000', { [ids.long]: 'x'.repeat(3001) }, 'answers.' + ids.long, 'Texto muito longo.'],
    ['telefone extra sem DDD', { [ids.tel]: '3333-4444' }, 'answers.' + ids.tel, 'Informe o telefone com DDD.'],
  ])('%s', (_name, patch, path, message) => {
    expect(issues(() => buildFormResponse(fields, { ...base, ...patch }))).toContainEqual({ path, message });
  });
  it('campo desconhecido é recusado', () => {
    const unknownId = randomUUID();
    expect(issues(() => buildFormResponse(fields, { ...base, [unknownId]: 'x' })))
      .toContainEqual({ path: `answers.${unknownId}`, message: 'Campo desconhecido.' });
  });
});

describe('telefones fixos e adicionais em formulários', () => {
  it.each(['+55 98888-1111', '+55 3333-4444', '98888-1111', '+55 01 98888-1111'])
    ('recusa %s sem DDD válido', (phone) => {
      const validation = issues(() => buildFormResponse(fields, { ...base, phone, [ids.tel]: phone }));
      expect(validation).toEqual(expect.arrayContaining([
        { path: 'answers.phone', message: 'Informe o telefone com DDD.' },
        { path: `answers.${ids.tel}`, message: 'Informe o telefone com DDD.' },
      ]));
    });

  it.each([
    ['(55) 98888-1111', '5555988881111'],
    ['(55) 3333-4444', '555533334444'],
    ['+55 (55) 98888-1111', '5555988881111'],
    ['55 (11) 3333-4444', '551133334444'],
    ['+55 (11) 3333-4444', '551133334444'],
    ['(11) 98888-1111', '5511988881111'],
    ['+1 202 555 0148', '12025550148'],
  ])('aceita %s e mantém a resposta digitada', (phone, key) => {
    const result = buildFormResponse(fields, { ...base, phone, [ids.tel]: phone });
    expect(result.profile).toMatchObject({ phone, phoneKey: key });
    expect(result.answers.find(({ fieldId }) => fieldId === ids.tel)?.value).toBe(phone);
  });
});

describe('envelope público', () => {
  it('consentimento ausente gera erro em consent com code VALIDATION', () => {
    expect(issues(() => parsePublic(publicSubmissionSchema, { formVersion: 1, answers: {} }))).toContainEqual({ path: 'consent', message: 'Marque a caixa para enviar.' });
  });
});
