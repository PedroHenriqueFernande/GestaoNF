/**
 * Registro dos ambientes da NFS-e nacional: fonte única de contrato, pasta dos XSD, host permitido, variáveis e tpAmb.
 * PRODUCTION fica sem pacote até a ativação (docs/operations/nfse-producao.md); sem ele, a nota real fica indisponível.
 */
export type NfseEnvironment = 'HOMOLOGATION' | 'PRODUCTION';
export type EnvironmentDefinition = {
  label: string;
  tpAmb: '1' | '2';
  contractId: string | null;
  /** Pasta em ./contracts com o pacote XSD oficial, copiado sem alterações. */
  schemaDir: string | null;
  allowedHost: string | null;
  urlVariable: string;
  enabledVariable: string;
};

// Só os testes alteram este objeto (tests/nfse-fixtures.ts). O código da aplicação apenas lê.
export const NFSE_ENVIRONMENTS: Record<NfseEnvironment, EnvironmentDefinition> = {
  HOMOLOGATION: { label: 'homologação', tpAmb: '2', contractId: 'national-homologation-20261124', schemaDir: 'homologation-20261124', allowedHost: 'sefin.producaorestrita.nfse.gov.br', urlVariable: 'NFSE_SEFIN_HOMOLOGATION_URL', enabledVariable: 'NFSE_HOMOLOGATION_ENABLED' },
  PRODUCTION: { label: 'produção', tpAmb: '1', contractId: null, schemaDir: null, allowedHost: null, urlVariable: 'NFSE_SEFIN_PRODUCTION_URL', enabledVariable: 'NFSE_PRODUCTION_ENABLED' },
};

export function asNfseEnvironment(value: string | null | undefined): NfseEnvironment {
  if (value === 'HOMOLOGATION' || value === 'PRODUCTION') return value;
  throw new Error('Ambiente fiscal desconhecido.');
}

export type EnvironmentUnavailableReason = 'PACKAGE_MISSING' | 'DISABLED' | 'URL_INVALID';

/** Disponível só com pacote registrado, flag ligada e URL https no host oficial do ambiente. */
export function environmentConfig(environment: NfseEnvironment) {
  const definition = NFSE_ENVIRONMENTS[environment];
  const baseUrl = officialBaseUrl(definition);
  const reason: EnvironmentUnavailableReason | null = !definition.contractId || !definition.schemaDir || !definition.allowedHost ? 'PACKAGE_MISSING'
    : process.env[definition.enabledVariable] !== 'true' ? 'DISABLED'
    : !baseUrl ? 'URL_INVALID' : null;
  return { environment, ...definition, baseUrl, available: reason === null, reason };
}

function officialBaseUrl(definition: EnvironmentDefinition): string | null {
  const raw = process.env[definition.urlVariable];
  if (!raw || !definition.allowedHost) return null;
  try {
    const url = new URL(raw);
    if (url.protocol !== 'https:' || url.hostname !== definition.allowedHost || url.username || url.password || url.search || url.hash || (url.port && url.port !== '443')) return null;
    return url.href.replace(/\/$/, '');
  } catch { return null; }
}
