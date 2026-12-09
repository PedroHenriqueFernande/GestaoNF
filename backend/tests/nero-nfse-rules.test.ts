// Regras puras do Nero NFS-e (Spec Nero NFS-e D14, D15, D22, RN15 a RN20 e seção 9).
import { describe, expect, it } from 'vitest';
import { operationKey } from '../src/assistant/actions/action.service.js';
import { buildSummary, PROPOSAL_QUESTIONS } from '../src/assistant/actions/action-summary.js';
import { environmentViolation, fiscalBatchViolation, proposalQuestion } from '../src/assistant/tools/nfse-batch.js';
import { cutText, finalNotice, joinNumbers, NFSE_TEXT, noticeText, waitingNotice, expiredNotice } from '../src/assistant/nfse-texts.js';
import { followupDecision } from '../src/assistant/fiscal/nfse-followup.service.js';
import type { OperationResult } from '../src/assistant/tools/types.js';
import { derivedKey } from '../src/common/derived-key.js';
import { canonicalJson, fiscalContent } from '../src/fiscal/nfse-fiscal-content.js';
import type { NfseSnapshot } from '../src/fiscal/nfse.types.js';

describe('chaves determinísticas', () => {
  it('operationKey continua igual e derivedKey usa o mesmo método', () => {
    expect(operationKey('a1', 0)).toBe(derivedKey('a1:0'));
    expect(derivedKey('x')).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-a[0-9a-f]{3}-[0-9a-f]{12}$/);
    expect(derivedKey('x')).toBe(derivedKey('x'));
    expect(derivedKey('x:preview')).not.toBe(derivedKey('x'));
  });
});

describe('conteúdo fiscal (D14, Spec Alíquota D30)', () => {
  const group = { key: 'k1', competence: '2026-12-01', totalAmount: '100.00', items: [{ id: 'i1', name: 'Consultoria', totalAmount: '100.00' }] };
  const snapshot = (over: Record<string, unknown> = {}) => ({ groups: [group], customer: { name: 'Cliente', taxId: '52998224725' }, issuer: { name: 'Empresa' },
    simplesOption: '2', specialTaxRegime: '0', ...over }) as unknown as NfseSnapshot;
  it('ignora a ordem das chaves, valores indefinidos, a chave técnica do grupo e o id dos itens', () => {
    expect(canonicalJson({ b: 1, a: [2, { d: 3, c: undefined }] })).toBe('{"a":[2,{"d":3}],"b":1}');
    expect(fiscalContent(snapshot({ groups: [{ ...group, key: 'k2', items: [{ ...group.items[0], id: 'i9' }] }] }))).toBe(fiscalContent(snapshot()));
  });
  it('muda quando muda o tomador', () => {
    expect(fiscalContent(snapshot({ customer: { name: 'Outro', taxId: '11144477735' } }))).not.toBe(fiscalContent(snapshot()));
  });
});

describe('pergunta da proposta (RN20, D16)', () => {
  it('lista fechada com as 11 perguntas; a pergunta abre o resumo; sem ela, o texto de hoje', () => {
    expect(PROPOSAL_QUESTIONS).toHaveLength(11);
    expect(buildSummary('Empresa Teste', ['Linha'], 10, 'TEXT')).toBe(['Posso gravar na *Empresa Teste*?', '', '1. Linha', '', 'Responda *sim* para gravar ou me diga o que mudar. Vale por 10 minutos.'].join('\n'));
    expect(buildSummary('Empresa Teste', ['Linha'], 10, 'TEXT', 'Emitir nota de homologação?').split('\n')[0]).toBe('Emitir nota de homologação na *Empresa Teste*?');
    expect(buildSummary('Empresa Teste', ['Linha'], 10, 'BUTTONS', 'Cancelar notas?').split('\n')[0]).toBe('Cancelar notas na *Empresa Teste*?');
  });
});

const op = (tool: string, numero_pedido: unknown = '12345') => ({ tool, args: { numero_pedido } });
const fiscal = (kind: 'ISSUE' | 'SUBSTITUTION' | 'CANCELLATION', environment: 'PRODUCTION' | 'HOMOLOGATION' = 'PRODUCTION', notes?: number): OperationResult =>
  ({ entityId: null, label: '', fiscal: { kind, environment, ...(notes ? { notes } : {}) } });
const plain: OperationResult = { entityId: null, label: '' };

describe('composição do lote (RN15 a RN18)', () => {
  it('aceita os lotes válidos', () => {
    expect(fiscalBatchViolation([op('criar_venda'), op('emitir_nfse', { $ref: 0 })])).toBeNull();
    expect(fiscalBatchViolation([op('corrigir_nfse'), op('alterar_venda'), op('emitir_nfse', 'pedido 12345')])).toBeNull();
    expect(fiscalBatchViolation([op('cancelar_nfse'), op('cancelar_nfse', '54321'), op('alterar_cliente')])).toBeNull();
  });
  it('M13a, M13b e M13c', () => {
    expect(fiscalBatchViolation([op('emitir_nfse'), op('emitir_nfse', '54321')])).toBe(NFSE_TEXT.oneEmission);
    expect(fiscalBatchViolation([op('corrigir_nfse'), op('alterar_venda')])).toBe(NFSE_TEXT.correctionNeedsEmission);
    expect(fiscalBatchViolation([op('emitir_nfse'), op('corrigir_nfse')])).toBe(NFSE_TEXT.correctionNeedsEmission);
    expect(fiscalBatchViolation([op('corrigir_nfse'), op('emitir_nfse', '54321')])).toBe(NFSE_TEXT.correctionNeedsEmission);
    expect(fiscalBatchViolation([op('cancelar_nfse'), op('emitir_nfse', '54321')])).toBe(NFSE_TEXT.cancelAlone);
    expect(fiscalBatchViolation([op('corrigir_nfse'), op('cancelar_nfse', '54321'), op('emitir_nfse')])).toBe(NFSE_TEXT.cancelAlone);
  });
  it('M13d depois do ensaio', () => {
    expect(environmentViolation([fiscal('CANCELLATION'), fiscal('CANCELLATION', 'HOMOLOGATION')])).toBe(NFSE_TEXT.oneEnvironment);
    expect(environmentViolation([plain, fiscal('ISSUE')])).toBeNull();
  });
});

describe('pergunta da proposta (RN20)', () => {
  it.each([
    [[fiscal('ISSUE', 'PRODUCTION', 1)], 'Emitir nota?'], [[fiscal('ISSUE', 'HOMOLOGATION', 1)], 'Emitir nota de homologação?'],
    [[plain, fiscal('ISSUE', 'PRODUCTION', 2)], 'Emitir notas?'], [[fiscal('ISSUE', 'HOMOLOGATION', 3)], 'Emitir notas de homologação?'],
    [[fiscal('SUBSTITUTION'), plain, fiscal('SUBSTITUTION', 'PRODUCTION', 1)], 'Substituir nota?'], [[fiscal('SUBSTITUTION', 'HOMOLOGATION', 1)], 'Substituir nota de homologação?'],
    [[fiscal('CANCELLATION')], 'Cancelar nota?'], [[fiscal('CANCELLATION', 'HOMOLOGATION')], 'Cancelar nota de homologação?'],
    [[fiscal('CANCELLATION'), fiscal('CANCELLATION')], 'Cancelar notas?'], [[fiscal('CANCELLATION', 'HOMOLOGATION'), fiscal('CANCELLATION', 'HOMOLOGATION')], 'Cancelar notas de homologação?'],
    [[plain], 'Posso gravar?'],
  ] as const)('%#: %s', (results, question) => {
    expect(proposalQuestion(results as unknown as OperationResult[])).toBe(question);
  });
});

describe('avisos (9.3)', () => {
  const issue = { kind: 'ISSUE' as const, pedido: '12345', empresa: 'Empresa Teste', environment: 'PRODUCTION' as const, authorized: ['10'], rejected: false, reason: null, original: null };
  it('M1 a M6 com sufixos de homologação e de PDF', () => {
    expect(finalNotice(issue)).toMatchObject({ code: 'M1', outcome: 'AUTHORIZED', pdf: true, text: '✅ NFS-e 10 do pedido 12345 autorizada na Empresa Teste.' });
    expect(finalNotice({ ...issue, authorized: ['10', '11', '12'] }).text).toBe('✅ NFS-e 10, 11 e 12 do pedido 12345 autorizadas na Empresa Teste.');
    expect(finalNotice({ ...issue, kind: 'SUBSTITUTION', original: '9' }).text).toBe('✅ NFS-e substituta 10 do pedido 12345 autorizada na Empresa Teste. A nota 9 foi substituída.');
    expect(finalNotice({ ...issue, rejected: true, reason: 'E1 Erro.' })).toMatchObject({ code: 'M4', outcome: 'PARTIAL', text: '⚠️ Do pedido 12345, a NFS-e 10 foi autorizada, mas parte dos serviços não foi. Motivo: E1 Erro.' });
    expect(finalNotice({ ...issue, authorized: [], rejected: true, reason: 'E1 Erro.' })).toMatchObject({ code: 'M5', outcome: 'REJECTED', pdf: false, text: '⚠️ A NFS-e do pedido 12345 não foi autorizada na Empresa Teste. Motivo: E1 Erro.' });
    expect(finalNotice({ ...issue, kind: 'SUBSTITUTION', original: '9', authorized: [], rejected: true, reason: 'E1 Erro.' }).text).toBe('⚠️ A NFS-e substituta do pedido 12345 não foi autorizada. A nota 9 continua valendo. Motivo: E1 Erro.');
    const homolog = finalNotice({ ...issue, environment: 'HOMOLOGATION' });
    expect(noticeText(homolog, true)).toBe('✅ NFS-e 10 do pedido 12345 autorizada na Empresa Teste. Nota de homologação, sem valor fiscal.');
    expect(noticeText(homolog, false)).toBe('✅ NFS-e 10 do pedido 12345 autorizada na Empresa Teste. Nota de homologação, sem valor fiscal. Se quiser o PDF ou o XML, é só pedir.');
    expect(noticeText(finalNotice({ ...issue, authorized: [], rejected: true, reason: 'x' }), false)).not.toContain('Se quiser o PDF');
  });
  it('M7, M7b, M8, M9 e corte do motivo em 700', () => {
    const cancel = { kind: 'CANCELLATION' as const, pedido: '12345', empresa: 'Empresa Teste', environment: 'PRODUCTION' as const, number: '10', rejected: false, reason: null };
    expect(finalNotice(cancel)).toMatchObject({ code: 'M7', outcome: 'CANCELLED', pdf: false, text: '✅ NFS-e 10 do pedido 12345 cancelada na Empresa Teste.' });
    expect(finalNotice({ ...cancel, rejected: true, reason: 'E2 Prazo.' }).text).toBe('⚠️ O cancelamento da NFS-e 10 do pedido 12345 foi recusado. Motivo: E2 Prazo.');
    expect(waitingNotice(issue)).toBe('⏳ A SEFIN ainda não respondeu sobre a NFS-e do pedido 12345. Assim que sair o resultado, eu te aviso.');
    expect(waitingNotice(cancel)).toBe('⏳ A SEFIN ainda não respondeu sobre o cancelamento da NFS-e 10 do pedido 12345. Assim que sair o resultado, eu te aviso.');
    expect(expiredNotice(issue)).toBe('A SEFIN ainda não deu o resultado da NFS-e do pedido 12345. Acompanhe no GestãoNF, em Portal de Serviços.');
    expect(expiredNotice(cancel)).toBe('A SEFIN ainda não deu o resultado do cancelamento da NFS-e 10. Acompanhe no GestãoNF, em Portal de Serviços.');
    const long = finalNotice({ ...issue, authorized: [], rejected: true, reason: 'x'.repeat(900) }).text;
    expect(long.endsWith(`${'x'.repeat(697)}...`)).toBe(true);
    expect(joinNumbers(['1', '2'])).toBe('1 e 2');
    expect(cutText('abcdef', 5)).toBe('ab...');
  });
});

describe('decisão do varredor (RN22 a RN24)', () => {
  const created = new Date('2026-12-08T12:00:00Z');
  const row = { createdAt: created, waitingNoticeAt: null as Date | null };
  const at = (seconds: number) => new Date(created.getTime() + seconds * 1000);
  it('final tem prioridade; espera única aos 60 s; vencido às 24 h', () => {
    expect(followupDecision(row, true, at(5))).toBe('FINAL');
    expect(followupDecision(row, false, at(59))).toBe('NONE');
    expect(followupDecision(row, false, at(60))).toBe('WAITING');
    expect(followupDecision({ ...row, waitingNoticeAt: at(60) }, false, at(3600))).toBe('NONE');
    expect(followupDecision({ ...row, waitingNoticeAt: at(60) }, false, at(86_400))).toBe('EXPIRED');
    expect(followupDecision(row, true, at(86_400))).toBe('FINAL');
  });
});
