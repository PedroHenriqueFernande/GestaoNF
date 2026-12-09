// Textos fixos do Nero NFS-e (Spec Nero NFS-e, seção 9). Sem travessão.
import type { NfseEnvironment } from '../fiscal/nfse-environments.js';

export const ENVIRONMENT_TEXT: Record<NfseEnvironment, string> = {
  PRODUCTION: 'produção (nota real, com valor fiscal)',
  HOMOLOGATION: 'homologação (teste, sem valor fiscal)',
};

/** RN9: motivos da substituição; rótulos iguais aos do site (NfseActionForm.tsx). */
export const SUBSTITUTION_REASONS = {
  OUTROS: { code: '99', label: 'Correção de dados da nota (outros)' },
  DESENQUADRAMENTO_SIMPLES: { code: '01', label: 'Desenquadramento do Simples Nacional' },
  ENQUADRAMENTO_SIMPLES: { code: '02', label: 'Enquadramento no Simples Nacional' },
  INCLUSAO_IMUNIDADE: { code: '03', label: 'Inclusão retroativa de imunidade ou isenção' },
  EXCLUSAO_IMUNIDADE: { code: '04', label: 'Exclusão retroativa de imunidade ou isenção' },
  REJEICAO_TOMADOR: { code: '05', label: 'Rejeição pelo tomador ou intermediário' },
} as const;

/** RN11: motivos do cancelamento; rótulos iguais aos do site. */
export const CANCEL_REASONS = {
  ERRO_EMISSAO: { code: '1', label: 'Erro na emissão' },
  SERVICO_NAO_PRESTADO: { code: '2', label: 'Serviço não prestado' },
  OUTROS: { code: '9', label: 'Outros' },
} as const;

/** Rótulos de leitura das notas (enviar_nota e consultar_venda, Spec 8.4 e 8.5). */
export const NOTE_SITUATION = { AUTHORIZED: 'AUTORIZADA', CANCELLED: 'CANCELADA', SUBSTITUTED: 'SUBSTITUIDA' } as const;
export const AMBIENTE = { PRODUCTION: 'produção', HOMOLOGATION: 'homologação' } as const;

export const NFSE_TEXT = {
  manyNotes: (pedido: string) => `O pedido ${pedido} tem mais de uma nota. Diga o número da nota que quer cancelar.`, // M10
  notOfOrder: (numero: string, pedido: string) => `A NFS-e ${numero} não é do pedido ${pedido}.`, // M11
  noActive: (pedido: string, acao: 'cancelar' | 'corrigir') => `O pedido ${pedido} não tem NFS-e autorizada para ${acao}.`, // M12
  oneEmission: 'Só consigo emitir uma nota por confirmação. Vamos uma de cada vez.', // M13a
  correctionNeedsEmission: 'Para corrigir a nota, a emissão da substituta precisa ir junto, na mesma confirmação.', // M13b
  cancelAlone: 'Cancelamento de nota não pode ir junto com emissão ou correção. Faça em confirmações separadas.', // M13c
  oneEnvironment: 'Separe as notas de produção e de homologação em confirmações diferentes.', // M13d
  followupPromise: 'Assim que a SEFIN responder, eu te aviso aqui.', // 9.2
  homologationSuffix: ' Nota de homologação, sem valor fiscal.',
  noPdfSuffix: ' Se quiser o PDF ou o XML, é só pedir.',
  /** Venda com a chave "Cancelar nota cancela venda" ligada (RN13, mesmo texto do site). */
  saleWillBeCanceled: 'Com a opção "Cancelar nota cancela venda" ligada, quando a SEFIN confirmar o cancelamento, a venda será cancelada e os recebimentos dela serão estornados.',
  saleStaysActive: 'A venda continua ativa porque ainda há outra NFS-e autorizada para ela.',
} as const;

export const joinNumbers = (numbers: readonly string[]) => numbers.length <= 1 ? numbers.join('') : `${numbers.slice(0, -1).join(', ')} e ${numbers[numbers.length - 1]}`;
export const cutText = (text: string, max: number) => text.length <= max ? text : `${text.slice(0, max - 3).trimEnd()}...`;

/** Fatos do desfecho, montados pelo varredor (D17). Sem dado pessoal: pedido, números e o motivo da SEFIN. */
export type FollowupFacts =
  | { kind: 'ISSUE' | 'SUBSTITUTION'; pedido: string; empresa: string; environment: NfseEnvironment; authorized: string[]; rejected: boolean; reason: string | null; original: string | null }
  | { kind: 'CANCELLATION'; pedido: string; empresa: string; environment: NfseEnvironment; number: string; rejected: boolean; reason: string | null };
export type FinalNotice = { code: 'M1' | 'M2' | 'M3' | 'M4' | 'M5' | 'M6' | 'M7' | 'M7b'; text: string; outcome: 'AUTHORIZED' | 'PARTIAL' | 'REJECTED' | 'CANCELLED' | 'CANCEL_REJECTED'; pdf: boolean };

/** Aviso final (M1 a M7b). `pdf`: há notas autorizadas desta solicitação para anexar (RN25). */
export function finalNotice(f: FollowupFacts): FinalNotice {
  const motivo = cutText(f.reason ?? '', 700);
  if (f.kind === 'CANCELLATION') {
    return f.rejected
      ? { code: 'M7b', outcome: 'CANCEL_REJECTED', pdf: false, text: `⚠️ O cancelamento da NFS-e ${f.number} do pedido ${f.pedido} foi recusado. Motivo: ${motivo}` }
      : { code: 'M7', outcome: 'CANCELLED', pdf: false, text: `✅ NFS-e ${f.number} do pedido ${f.pedido} cancelada na ${f.empresa}.` };
  }
  const homologation = f.environment === 'HOMOLOGATION' ? NFSE_TEXT.homologationSuffix : '';
  if (!f.authorized.length) {
    return f.kind === 'SUBSTITUTION'
      ? { code: 'M6', outcome: 'REJECTED', pdf: false, text: `⚠️ A NFS-e substituta do pedido ${f.pedido} não foi autorizada. A nota ${f.original} continua valendo. Motivo: ${motivo}` }
      : { code: 'M5', outcome: 'REJECTED', pdf: false, text: `⚠️ A NFS-e do pedido ${f.pedido} não foi autorizada na ${f.empresa}. Motivo: ${motivo}` };
  }
  const numbers = joinNumbers(f.authorized);
  if (f.rejected) return { code: 'M4', outcome: 'PARTIAL', pdf: true, text: `⚠️ Do pedido ${f.pedido}, a NFS-e ${numbers} foi autorizada, mas parte dos serviços não foi. Motivo: ${motivo}${homologation}` };
  if (f.kind === 'SUBSTITUTION') return { code: 'M3', outcome: 'AUTHORIZED', pdf: true, text: `✅ NFS-e substituta ${numbers} do pedido ${f.pedido} autorizada na ${f.empresa}. A nota ${f.original} foi substituída.${homologation}` };
  return f.authorized.length > 1
    ? { code: 'M2', outcome: 'AUTHORIZED', pdf: true, text: `✅ NFS-e ${numbers} do pedido ${f.pedido} autorizadas na ${f.empresa}.${homologation}` }
    : { code: 'M1', outcome: 'AUTHORIZED', pdf: true, text: `✅ NFS-e ${numbers} do pedido ${f.pedido} autorizada na ${f.empresa}.${homologation}` };
}

/** Texto final: sem o PDF anexado (D3, falha do staging ou capacidade), M1 a M4 convidam a pedir o arquivo. */
export const noticeText = (notice: FinalNotice, attached: boolean) => notice.pdf && !attached ? `${notice.text}${NFSE_TEXT.noPdfSuffix}` : notice.text;

/** M8. */
export const waitingNotice = (f: FollowupFacts) => f.kind === 'CANCELLATION'
  ? `⏳ A SEFIN ainda não respondeu sobre o cancelamento da NFS-e ${f.number} do pedido ${f.pedido}. Assim que sair o resultado, eu te aviso.`
  : `⏳ A SEFIN ainda não respondeu sobre a NFS-e do pedido ${f.pedido}. Assim que sair o resultado, eu te aviso.`;

/** M9. */
export const expiredNotice = (f: FollowupFacts) => f.kind === 'CANCELLATION'
  ? `A SEFIN ainda não deu o resultado do cancelamento da NFS-e ${f.number}. Acompanhe no GestãoNF, em Portal de Serviços.`
  : `A SEFIN ainda não deu o resultado da NFS-e do pedido ${f.pedido}. Acompanhe no GestãoNF, em Portal de Serviços.`;
