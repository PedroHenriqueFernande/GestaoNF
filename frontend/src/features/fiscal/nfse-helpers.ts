import { api } from '../../api/client';
import type { PermissionView } from '../permissions/usePermissions';
/** Auxiliares de NFS-e da lista de vendas (botão da linha e menu ⋯): permissões, PDFs em nova guia e download. */

/** Chaves de NFS-e (D7), resolvidas uma vez e passadas aos filhos no lugar do antigo papel fixo. */
export type NfsePermissions = Readonly<{ issue: boolean; cancel: boolean; correct: boolean }>;
export const nfsePermissions = (access: Pick<PermissionView, 'can'>): NfsePermissions =>
  ({ issue: access.can('sales.nfse_issue'), cancel: access.can('sales.nfse_cancel'), correct: access.can('sales.nfse_edit') });

/**
 * Abre um PDF numa nova guia, no visualizador do navegador (imprimir ou baixar, sem salvar no computador).
 * A guia abre já no clique: aberta depois das chamadas, o navegador a bloquearia como pop-up. Em erro, ela é fechada.
 */
async function openPdfTab(title: string, waiting: string, load: () => Promise<Blob>) {
  const tab = window.open('', '_blank');
  if (tab) {
    tab.document.title = title;
    tab.document.body.style.cssText = 'margin:0;display:grid;place-items:center;height:100vh;font:14px system-ui,sans-serif;color:#5b6b75;background:#f5f7f9';
    tab.document.body.textContent = waiting;
  }
  try {
    const pdf = await load();
    // A URL fica válida enquanto o sistema estiver aberto: o visualizador a usa de novo para imprimir e baixar.
    const url = URL.createObjectURL(pdf.type === 'application/pdf' ? pdf : new Blob([pdf], { type: 'application/pdf' }));
    if (tab && !tab.closed) tab.location.href = url; else window.open(url, '_blank');
  } catch (cause) { tab?.close(); throw cause; }
}

/** Prévia da NFS-e (dados atuais da venda, sem valor fiscal). */
export const openNfsePreviewPdf = (companyId: string, saleId: string, saleVersion: number) => openPdfTab('Prévia da NFS-e', 'Preparando a prévia da NFS-e…', async () => {
  const preview = await api.previewNfse(companyId, saleId, { expectedSaleVersion: saleVersion }, crypto.randomUUID());
  return api.nfsePreviewPdf(companyId, preview.id);
});

/** A NFS-e autorizada da venda, gerada do XML oficial. É o que "Visualizar nota" mostra. */
export const openNfseDocumentPdf = (companyId: string, saleId: string) => openPdfTab('NFS-e', 'Gerando o PDF da NFS-e…', () => api.nfseSalePdf(companyId, saleId));

export function download(blob: Blob, name: string) { const url = URL.createObjectURL(blob); const link = document.createElement('a'); link.href = url; link.download = name; link.click(); window.setTimeout(() => URL.revokeObjectURL(url), 1000); }

/** `lastError` traz o texto fixo na 1ª linha e o detalhe da SEFIN nas seguintes; o aviso mostra tudo numa linha. */
export const oneLine = (text: string) => text.replace(/\s*\n\s*/g, '; ');

/** Prefixo da consulta dos avisos de recusa (D15); invalidado ao emitir ou pedir cancelamento para ativar o `watch`. */
export const NFSE_REJECTIONS_KEY = ['nfse-rejections'] as const;
