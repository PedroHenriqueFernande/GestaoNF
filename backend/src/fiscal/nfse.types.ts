import type { NfseWithholding } from './nfse-withholding.js';
export type NfseIssue = { code: string; message: string; field: string; target: 'company' | 'customer' | 'service' | 'sale' | 'series' | 'integration'; severity: 'ERROR' | 'WARNING' };
export type NfseParty = { name: string; taxId: string | null; email: string | null; street: string | null; number: string | null; district: string | null; cityName: string | null; cityIbgeCode: string | null; postalCode: string | null; stateCode: string | null; municipalRegistration?: string | null };
/** Grupo IBSCBS da DPS (Spec IBS/CBS 6.3): cIndOp, CST derivado do cClassTrib e cClassTrib. */
export type NfseIbsCbs = { operationIndicatorCode: string; cst: string; classCode: string };
export type NfseGroup = {
  key: string; competence: string; municipalityIbgeCode: string | null; nationalTaxCode: string | null; nbsCode: string | null; municipalTaxCode: string | null;
  description: string; grossAmount: string; discountAmount: string; totalAmount: string;
  ruleName: string | null; issWithholding: boolean; issRatePercent: string | null;
  items: Array<{ id: string; serviceId: string; name: string; quantity: string; unitPrice: string; grossAmount: string; discountAmount: string; totalAmount: string }>;
  /** Só com competência a partir de 2027 (D6). Snapshot antigo não tem a propriedade: ler como null. */
  ibsCbs?: NfseIbsCbs | null;
  /** Retenções de ISS e INSS calculadas na prévia (Spec Anexo IV). Snapshot antigo não tem a propriedade: ler como null. */
  withholding?: NfseWithholding | null;
};
export type NfseSnapshot = {
  schemaVersion: 1; saleId: string; saleVersion: number; orderCode: string; generatedAt: string; contractVersion: string;
  environment: 'HOMOLOGATION' | 'PRODUCTION' | null;
  series: { id: string; number: number; nextNumber: string; version: number } | null;
  issuer: NfseParty; customer: NfseParty; customerId: string;
  simplesOption: string | null; simplesTaxationRegime: string | null; specialTaxRegime: string | null;
  /** Alíquota do Simples resolvida e congelada na prévia (Spec Alíquota D16). Ausente em snapshots anteriores (D17). */
  simplesTotalTaxPercent?: string | null;
  groups: NfseGroup[]; totalAmount: string; issues: NfseIssue[]; input: { competence?: string; municipalityIbgeCode?: string; simplesTotalTaxPercent?: string };
  certificate: { id: string; status: string; trusted: boolean; expiresAt: string } | null;
  substitution?: NfseSubstitution;
};
export type NfseSubstitution = { documentId: string; accessKey: string; reasonCode: string; reasonText: string | null };
export type NfsePreview = NfseSnapshot & { id: string; hash: string; stale: boolean; emissionIssues: NfseIssue[]; canEmit: boolean };
