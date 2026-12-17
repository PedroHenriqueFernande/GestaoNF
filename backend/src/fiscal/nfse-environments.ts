/**
 * Registro dos ambientes da NFS-e nacional: fonte única de contrato, pasta dos XSD, host permitido, variáveis e tpAmb.
 * Sem pacote registrado num ambiente, a emissão nele fica indisponível (docs/operations/nfse-producao.md).
 */
export type NfseEnvironment = 'HOMOLOGATION' | 'PRODUCTION';
export type NfseLayoutVersion = '1.01' | '1.02';
export type EnvironmentDefinition = {
  label: string;
  tpAmb: '1' | '2';
  /** Versão do leiaute (atributo versao, TVerNFSe) aceita pelos endpoints do ambiente; o montador traduz a versão em campos (nfse-contract.ts). */
  layoutVersion: NfseLayoutVersion;
  contractId: string | null;
  /** Pasta em ./contracts com o pacote XSD oficial; correção local só comentada com `GestaoNF <data>`. */
  schemaDir: string | null;
  allowedHost: string | null;
  urlVariable: string;
  enabledVariable: string;
  /** Liga o grupo IBSCBS e a emissão de competência a partir de 2027 neste ambiente (Spec IBS/CBS 13). Desligar e reiniciar API e worker reverte. */
  ibsCbsVariable: string;
};

// Só os testes alteram este objeto (tests/nfse-fixtures.ts). O código da aplicação apenas lê.
export const NFSE_ENVIRONMENTS: Record<NfseEnvironment, EnvironmentDefinition> = {
  // A Produção Restrita só aceita 1.02: em 07/12/2026 só "1.02" passou no esquema (1.00, 1.01, 1.10 e 2.00 voltaram E1235),
  // embora o pacote XSD publicado (20261124) ainda liste 1.00|1.01 (o 1.02 foi acrescentado localmente, comentado no XSD).
  HOMOLOGATION: { label: 'homologação', tpAmb: '2', layoutVersion: '1.02', contractId: 'national-homologation-20261124', schemaDir: 'homologation-20261124', allowedHost: 'sefin.producaorestrita.nfse.gov.br', urlVariable: 'NFSE_SEFIN_HOMOLOGATION_URL', enabledVariable: 'NFSE_HOMOLOGATION_ENABLED', ibsCbsVariable: 'NFSE_IBSCBS_HOMOLOGATION_ENABLED' },
  // D16 (08/12/2026): produção no leiaute 1.01 (NT 004) até a SEFIN publicar os endpoints e o pacote 1.02. Troca: docs/operations/nfse-producao.md, "Troca do leiaute de produção".
  PRODUCTION: { label: 'produção', tpAmb: '1', layoutVersion: '1.01', contractId: 'national-production-20260209', schemaDir: 'production-20260209', allowedHost: 'sefin.nfse.gov.br', urlVariable: 'NFSE_SEFIN_PRODUCTION_URL', enabledVariable: 'NFSE_PRODUCTION_ENABLED', ibsCbsVariable: 'NFSE_IBSCBS_PRODUCTION_ENABLED' },
};

export function asNfseEnvironment(value: string | null | undefined): NfseEnvironment {
  if (value === 'HOMOLOGATION' || value === 'PRODUCTION') return value;
  throw new Error('Ambiente fiscal desconhecido.');
}

/** Flag do IBS/CBS do ambiente: com ela desligada, competência a partir de 2027 continua bloqueada na prévia (D10). */
export const ibsCbsEnabled = (environment: NfseEnvironment) => process.env[NFSE_ENVIRONMENTS[environment].ibsCbsVariable] === 'true';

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
