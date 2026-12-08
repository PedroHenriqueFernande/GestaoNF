// backend/src/assistant/nero-format.ts
/** Negrito do WhatsApp; remove asteriscos internos para não quebrar a marcação. */
export const bold = (text: string) => `*${text.replace(/\*/g, '')}*`;

export const money = (value: number | string) => new Intl.NumberFormat('pt-BR', { style: 'currency', currency: 'BRL' }).format(Number(value));

export const brDate = (isoDate: string) => isoDate.split('-').reverse().join('/');

/** Data (e, se pedido, hora) no fuso da empresa, no formato brasileiro. */
export const brDateIn = (date: Date, timezone: string, withTime = false) => new Intl.DateTimeFormat('pt-BR', {
  timeZone: timezone, day: '2-digit', month: '2-digit', year: 'numeric', ...(withTime ? { hour: '2-digit', minute: '2-digit' } : {}),
}).format(date);

/** Rótulo do ambiente da NFS-e (Tipo de emissão na tela Empresa; ambiente da série). */
export const NFSE_ENVIRONMENT_LABEL: Record<string, string> = { HOMOLOGATION: 'Homologação', PRODUCTION: 'Produção' };

/** Tamanho de arquivo para o histórico e para o resumo das propostas. */
export function fileSize(bytes: number) {
  return bytes < 1024 * 1024
    ? `${Math.max(1, Math.round(bytes / 1024))} KB`
    : `${(bytes / (1024 * 1024)).toFixed(1).replace('.', ',')} MB`;
}

/** Nome da empresa no topo apenas para quem tem várias empresas vinculadas. */
export function withCompanyHeader(text: string, companyName: string, companyCount: number) {
  return companyCount > 1 ? `${bold(companyName)}\n${text}` : text;
}

/** ID do botão clicado, a partir do payload da mensagem recebida da Meta. */
export function buttonReplyId(payload: unknown): string | null {
  const interactive = (payload as { interactive?: { button_reply?: { id?: unknown } } } | null)?.interactive;
  const id = interactive?.button_reply?.id;
  return typeof id === 'string' && id ? id : null;
}
