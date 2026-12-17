// Regras do prompt para NFS-e (Spec Nero NFS-e 16.1 a 16.4).
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { buildInstructions, NERO_PROMPT_VERSION, ONLY_ON_WEB_GUIDANCE } from '../src/assistant/prompt.js';

const companies = [{ label: 'Empresa A', today: '2026-12-08' }];
const write = buildInstructions({ companies, focus: 'Empresa A', canWrite: true, pendingSummaries: [], confirmation: 'TEXT' });
const readOnly = buildInstructions({ companies, focus: 'Empresa A', canWrite: false, pendingSummaries: [] });

describe('prompt: notas fiscais', () => {
  it('versão nova, maior que a vigente antes desta funcionalidade', () => {
    expect(NERO_PROMPT_VERSION > '2026-12-08.6').toBe(true);
    expect(NERO_PROMPT_VERSION).toMatch(/^\d{4}-\d{2}-\d{2}\.\d+$/);
  });
  it('arquivos e situação valem com e sem gravação; o aviso antigo de PDF sai', () => {
    for (const text of [write, readOnly]) {
      expect(text).toContain('use enviar_nota');
      expect(text).toContain('Quando perguntarem se a nota saiu, use enviar_nota com PDF.');
      expect(text).not.toContain('Ainda não envio o PDF da nota fiscal');
    }
  });
  it('gravação: lote, justificativa, nunca anunciar o resultado e alíquota do controle no site', () => {
    expect(write).toContain('proponha criar_venda e emitir_nfse com {"$ref": n} no mesmo lote');
    expect(write).toContain('corrigir_nfse, as alterações e emitir_nfse, nessa ordem e no mesmo lote');
    expect(write).toContain('numa frase de 15 a 255 caracteres, só com o que o usuário disse');
    expect(write).toContain('Nunca diga que a nota foi emitida, corrigida ou cancelada.');
    expect(write).toContain('preencher a Alíquota do Simples no controle tributário, em Fiscal › Controle de tributação, no site');
    expect(write).not.toContain('Cadastros › Empresa, no site');
    expect(write.split('\n').find(line => line.includes('Alíquota do Simples no controle tributário'))).not.toMatch(/[—–]/);
    expect(readOnly).not.toContain('use cancelar_nfse');
  });
  it('permissão negada cobre a nota; desistir da correção e reconsultar ficam no site', () => {
    expect(write).toContain('emitir, corrigir ou cancelar nota fiscal, enviar o PDF ou o XML da nota');
    expect(write).toContain(`desistir da correção de uma nota ou reconsultar uma nota sem resposta, responda exatamente: "${ONLY_ON_WEB_GUIDANCE}, em Portal de Serviços."`);
  });
  it('ajuda do WhatsApp sem a frase antiga e sem enquete', () => {
    const help = readFileSync(new URL('../src/support/help/nero-whatsapp.md', import.meta.url), 'utf8');
    expect(help).not.toContain('Para obter o PDF da nota fiscal, acesse o pedido no GestãoNF');
    expect(help).toContain('Peça para emitir, corrigir ou cancelar a nota de um pedido');
    expect(help).not.toContain('enquete');
  });
});
