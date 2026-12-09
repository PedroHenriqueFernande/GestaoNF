// Regras do prompt para XMLs e e-mail da contabilidade (Spec Nero XMLs, seção 9).
import { describe, expect, it } from 'vitest';
import { buildInstructions, NERO_PROMPT_VERSION, ONLY_ON_WEB_GUIDANCE } from '../src/assistant/prompt.js';
import { NOT_ALLOWED_GUIDANCE } from '../src/permissions/actor.js';

const companies = [{ label: 'Empresa A', today: '2026-12-08' }];
const write = buildInstructions({ companies, focus: 'Empresa A', canWrite: true, pendingSummaries: [], confirmation: 'TEXT' });
const readOnly = buildInstructions({ companies, focus: 'Empresa A', canWrite: false, pendingSummaries: [] });

describe('prompt: XMLs das notas e e-mail da contabilidade', () => {
  it('pasta pelo WhatsApp, mês obrigatório e destinos permitidos valem com e sem gravação', () => {
    for (const text of [write, readOnly]) {
      expect(text).toContain('use enviar_xmls_whatsapp: o arquivo segue junto com a sua resposta');
      expect(text).toContain('se o usuário não disser o mês, pergunte qual mês antes de usar enviar_xmls_whatsapp ou enviar_xmls_contador');
      expect(text).toContain('Mês dito sem ano é o mais recente com esse nome que já começou.');
      expect(text).toContain('ofereça trocar o e-mail da contabilidade');
    }
  });
  it('gravação: contador, e-mail digitado e ordem do lote', () => {
    expect(write).toContain('proponha enviar_xmls_contador com o ano e o mês');
    expect(write).toContain('Se o e-mail veio em "(mensagem de voz transcrita)", não proponha: peça para ele digitar o e-mail.');
    expect(write).toContain('alterar_email_contabilidade primeiro');
    expect(readOnly).not.toContain('proponha enviar_xmls_contador');
  });
  it('permissão negada cobre os temas novos; remover o e-mail fica no site', () => {
    const notAllowed = write.split('\n').find((line) => line.includes(NOT_ALLOWED_GUIDANCE));
    expect(notAllowed).toContain('regras de tributação, enviar os XMLs das notas pelo WhatsApp ou ao contador, alterar o e-mail da contabilidade, consultar usuários e convites');
    expect(write).toContain('Se pedirem para alterar dados da empresa (menos o e-mail da contabilidade) ou o logo');
    expect(write).toContain(`Para remover o e-mail da contabilidade: "${ONLY_ON_WEB_GUIDANCE}, em Empresa."`);
  });
  it('a versão do prompt subiu', () => {
    expect(NERO_PROMPT_VERSION).not.toBe('2026-12-08.3');
    expect(NERO_PROMPT_VERSION).toMatch(/^\d{4}-\d{2}-\d{2}\.\d+$/);
  });
});
