// backend/src/assistant/company-selection.ts
import type { OutboundButton } from '../whatsapp/meta-cloud.client.js';

export type CompanyOption = { companyId: string; companyLinkId: string; tradeName: string };
export const COMPANY_BUTTON_PREFIX = 'nero:company:';

const normalize = (value: string) => value.normalize('NFD').replace(/[\u0300-\u036f]/g, '').trim().toLowerCase();

/** Posição apresentada ao usuário (1, 2, ...) e o vínculo da empresa que ela designava naquela saída. */
export type CompanyListSnapshot = { position: number; companyLinkId: string }[];
export const STALE_COMPANY_CHOICE = 'STALE' as const;
export type WahaCompanyChoice = CompanyOption | typeof STALE_COMPANY_CHOICE | null;

export function companyQuestion(options: CompanyOption[], style: 'BUTTONS' | 'TEXT' = 'BUTTONS', prefix?: string): { body: string; buttons?: OutboundButton[]; snapshot?: CompanyListSnapshot } {
  // WAHA não tem botões: sempre lista numerada em texto, e as posições apresentadas viram snapshot da conversa.
  if (style === 'TEXT') {
    return {
      body: [...(prefix ? [prefix, ''] : []), 'Para qual empresa?', '', ...options.map((option, index) => `${index + 1} — ${option.tradeName}`), '', 'Responda com o número.'].join('\n'),
      snapshot: options.map((option, index) => ({ position: index + 1, companyLinkId: option.companyLinkId })),
    };
  }
  // A Meta rejeita botões com título repetido: se os títulos truncados colidirem, cai na lista numerada.
  const titles = options.map((option) => option.tradeName.slice(0, 20).trim().toLowerCase());
  if (options.length <= 3 && new Set(titles).size === titles.length) {
    return { body: 'Para qual empresa?', buttons: options.map((option) => ({ id: `${COMPANY_BUTTON_PREFIX}${option.companyLinkId}`, title: option.tradeName.slice(0, 20) })) };
  }
  return { body: ['Para qual empresa?', '', ...options.map((option, index) => `${index + 1} — ${option.tradeName}`), '', 'Responda com o número.'].join('\n') };
}

export function findCompanyByName(options: CompanyOption[], name: string | null) {
  if (!name) return null;
  const matches = options.filter((option) => normalize(option.tradeName) === normalize(name));
  return matches.length === 1 ? matches[0] : null;
}

/**
 * Escolha de empresa no WAHA. O número resolve contra o snapshot da última lista apresentada, nunca contra a lista
 * recalculada: uma posição só vale para a empresa que ela designava e enquanto ela continuar elegível. Sem snapshot
 * (nenhuma lista foi apresentada) nada é escolha. Posição ou empresa que não vale mais é `STALE`, nunca outra empresa.
 */
export function resolveWahaCompany(snapshot: CompanyListSnapshot | null, eligible: CompanyOption[], text: string | null): WahaCompanyChoice {
  if (!snapshot?.length) return null;
  const value = text?.trim() ?? '';
  const number = value.match(/^(?:op[cç][aã]o\s+)?([1-9]\d*)[.)]?$/i);
  if (number) {
    const entry = snapshot.find((item) => item.position === Number(number[1]));
    const company = entry ? eligible.find((item) => item.companyLinkId === entry.companyLinkId) : undefined;
    return company ?? STALE_COMPANY_CHOICE;
  }
  // Por nome: só entre as empresas apresentadas que continuam elegíveis.
  const presented = new Set(snapshot.map((item) => item.companyLinkId));
  return findCompanyByName(eligible.filter((item) => presented.has(item.companyLinkId)), value);
}

export function resolveCompany(options: CompanyOption[], input: { text: string | null; buttonId: string | null }) {
  if (input.buttonId?.startsWith(COMPANY_BUTTON_PREFIX)) {
    const linkId = input.buttonId.slice(COMPANY_BUTTON_PREFIX.length);
    return options.find((option) => option.companyLinkId === linkId) ?? null;
  }
  const text = input.text?.trim() ?? '';
  const number = text.match(/^(?:op[cç][aã]o\s+)?([1-9]\d*)[.)]?$/i);
  if (number) return options[Number(number[1]) - 1] ?? null;
  return findCompanyByName(options, text);
}
