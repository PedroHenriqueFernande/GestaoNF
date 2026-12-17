import { describe, expect, it } from 'vitest';
import { SupportHelpCatalog } from '../src/support/help-catalog.js';
import { NFSE_MESSAGES } from '../src/fiscal/nfse-messages.js';

// Ajuda das retenções de ISS e INSS (Spec Anexo IV §12, Plan 8.1): o catálogo carrega e os textos que o usuário vê na recusa estão explicados.
const catalog = SupportHelpCatalog.load();
const article = (id: string) => catalog.get(id)!.conteudo;

describe('ajuda das retenções', () => {
  it('nenhum artigo de ajuda usa travessão', () => {
    for (const { id } of catalog.list()) expect(article(id), id).not.toMatch(/[—–]/);
  });
  it('emitir-nfse explica as retenções, o ajuste manual das parcelas, os pisos e as dispensas', () => {
    const text = article('emitir-nfse');
    expect(text).toContain('## Retenções de ISS e INSS');
    for (const part of ['ajuste as parcelas da venda à mão', 'Valor estimado a receber', 'art. 115', 'arts. 116 e 117', 'art. 116, §1º', '80%', '65%', '50%', 'R$ 10,00', 'discriminados no contrato'])
      expect(text, part).toContain(part);
  });
  it('emitir-nfse traz cada mensagem de retenção da prévia e a recusa da SEFIN', () => {
    const text = article('emitir-nfse');
    for (const start of ['Notas de MEI não podem ter retenção de ISS nem de INSS.', 'Informe o ISS (%) no controle tributário de', 'A retenção de INSS só se aplica a serviços do Anexo IV (categoria 14).',
      'O INSS (%) de', 'A base da retenção de INSS de', 'A retenção de INSS de', 'Para reter ISS ou INSS, o cliente precisa ser pessoa jurídica', 'Retenções desta nota: INSS R$', 'A retenção de ISS ou INSS só vale para nota com um serviço.'])
      expect(text, start).toContain(start);
    expect(text).toContain(NFSE_MESSAGES.ISS_WITHHOLDING_MUNICIPALITY);
  });
  it('vigilância e limpeza emitem no município da empresa; 07.10 só até 31/12/2026', () => {
    for (const id of ['servicos', 'emitir-nfse']) {
      expect(article(id), id).toContain('município da empresa');
      expect(article(id), id).toContain('31/12/2026');
    }
  });
  it('tributacao explica o INSS só no Anexo IV, o ISS retido e o limite de 11%', () => {
    const text = article('tributacao');
    for (const part of ['Anexo IV', 'alíquota do ISS retido', '0,01% e 5,00%', '0 a 11%']) expect(text, part).toContain(part);
    expect(text).not.toContain('ainda não é emitido');
  });
  it('a Alíquota do Simples mora só na regra de tributação (Spec Anexo IV D9)', () => {
    expect(article('empresa')).not.toContain('preencha a **Alíquota do Simples Nacional');
    expect(article('empresa')).toContain('não fica mais no cadastro da empresa');
    expect(article('tributacao')).toContain('obrigatória para ME/EPP');
    expect(article('tributacao')).toContain('não é a alíquota do ISS');
    expect(article('fator-r')).not.toContain('Usar X% como alíquota');
    expect(article('fator-r')).toContain('não grava nada');
    expect(article('emitir-nfse')).toContain('Escolha na venda um controle tributário com a Alíquota do Simples Nacional (tributos aproximados). Cadastre em Fiscal › Controle de tributação.');
    expect(article('emitir-nfse')).not.toContain('no cadastro da empresa, em Cadastros › Empresa. Ela é diferente');
  });
});
