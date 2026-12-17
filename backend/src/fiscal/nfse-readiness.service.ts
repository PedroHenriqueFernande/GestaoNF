import { Inject, Injectable, UnprocessableEntityException } from '@nestjs/common';
import { and, count, eq, isNull } from 'drizzle-orm';
import { companies, companyFiscalCertificates, nfseSeries, services } from '@gestaonf/database/schema';
import { isValidCnpj } from '../customers/tax-id.js';
import { DatabaseService } from '../database/database.module.js';
import { CertificateService } from './certificate.service.js';
import { dpsIdentifier } from './nfse-contract.js';
import { NFSE_ENVIRONMENTS, asNfseEnvironment, environmentConfig, type NfseEnvironment } from './nfse-environments.js';
import { NFSE_MESSAGES, withSefinDetail } from './nfse-messages.js';
import { formatSimplesTotalTax, normalizeSimplesTotalTax } from './simples-regime.js';
import { NationalNfseClient, NationalTransportError, dpsLookupPath, nationalErrors } from './nfse-national.client.js';
import { requireMembershipPermission, requireMembershipPolicy } from '../permissions/permission-resolver.js';

export type ReadinessCheck = { code: string; label: string; status: 'OK' | 'WARNING' | 'ERROR'; message: string };
export type ConnectionResult = { ok: boolean; outcome: 'ACCEPTED' | 'REFUSED' | 'UNEXPECTED' | 'UNREACHABLE'; httpStatus: number | null; probe: string; message: string };

@Injectable()
export class NfseReadinessService {
  constructor(@Inject(DatabaseService) private readonly database: DatabaseService,
    @Inject(CertificateService) private readonly certificates: CertificateService, @Inject(NationalNfseClient) private readonly client: NationalNfseClient) {}

  async check(companyId: string, userId: string) {
    await requireMembershipPolicy(this.database.db, userId, companyId, { kind: 'any', keys: ['sales.nfse_issue', 'sales.nfse_edit', 'fiscal.series'] }, 'GET /fiscal/nfse/readiness', 'read');
    const checks: ReadinessCheck[] = [];
    const add = (code: string, label: string, status: ReadinessCheck['status'], message: string) => checks.push({ code, label, status, message });

    const [company] = await this.database.db.select().from(companies).where(eq(companies.id, companyId)).limit(1);
    const [certificate] = await this.database.db.select({
      notAfter: companyFiscalCertificates.notAfter,
      subjectTaxId: companyFiscalCertificates.subjectTaxId,
    }).from(companyFiscalCertificates)
      .where(and(eq(companyFiscalCertificates.companyId, companyId), eq(companyFiscalCertificates.status, 'ACTIVE'))).limit(1);
    if (!certificate) {
      add('CERTIFICATE', 'Certificado A1 da empresa', 'ERROR', 'Cadastre o certificado A1 da empresa em Empresa → Certificado digital.');
    } else if (certificate.notAfter <= new Date()) {
      add('CERTIFICATE', 'Certificado A1 da empresa', 'ERROR', 'O certificado venceu. Cadastre um certificado A1 válido em Empresa → Certificado digital.');
    } else if (certificate.subjectTaxId !== company.taxId) {
      add('CERTIFICATE', 'Certificado A1 da empresa', 'ERROR', 'Cadastre um certificado A1 vinculado ao CNPJ da empresa.');
    } else {
      add('CERTIFICATE', 'Certificado A1 da empresa', 'OK', `Cadastrado, com validade até ${certificate.notAfter.toLocaleDateString('pt-BR')}.`);
    }

    const problems: string[] = [];
    if (company.kind !== 'PJ' || company.countryCode !== 'BR' || !company.taxId || !isValidCnpj(company.taxId)) problems.push('Informe um CNPJ válido de empresa brasileira.');
    if (!company.cityIbgeCode) problems.push('Informe o CEP da empresa no cadastro para identificarmos o município.');
    if (!['2', '3'].includes(company.simplesNationalOption ?? '')) problems.push('Informe o enquadramento no Simples Nacional (MEI ou ME/EPP).');
    problems.length ? add('COMPANY', 'Cadastro da empresa', 'ERROR', problems.join(' ')) : add('COMPANY', 'Cadastro da empresa', 'OK', 'Dados fiscais completos.');
    if (company.simplesNationalOption === '3') {
      company.municipalRegistration ? add('COMPANY_IM', 'Inscrição municipal', 'OK', `Informada (${company.municipalRegistration}).`)
        : add('COMPANY_IM', 'Inscrição municipal', 'WARNING', 'Se a empresa possui inscrição municipal, informe o número no cadastro da empresa.');
      const totalTax = normalizeSimplesTotalTax(company.simplesTotalTaxPercent);
      totalTax ? add('TOTAL_TAX', 'Alíquota do Simples Nacional', 'OK', `Informada: ${formatSimplesTotalTax(totalTax)}.`)
        : add('TOTAL_TAX', 'Alíquota do Simples Nacional', 'ERROR', 'Informe a Alíquota do Simples Nacional (tributos aproximados) no cadastro da empresa, em Cadastros › Empresa.');
      // Spec IBS/CBS 8.4: só aviso. A exigência de verdade está na prévia, para competência a partir de 2027.
      if (company.simplesIbsCbsRegime !== '1') add('IBS_CBS_REGIME', 'Apuração do IBS e da CBS', 'WARNING', 'Informe como a empresa apura o IBS e a CBS em Cadastros › Empresa. É necessário para notas com competência a partir de 01/01/2027.');
    }
    const [unclassified] = await this.database.db.select({ total: count() }).from(services)
      .where(and(eq(services.companyId, companyId), eq(services.status, 'ACTIVE'), isNull(services.operationIndicatorCode)));
    if (unclassified.total > 0) add('SERVICES_IBS_CBS', 'Classificação do IBS/CBS dos serviços', 'WARNING', `${unclassified.total} serviço(s) sem a classificação do IBS/CBS. Complete a aba Fiscal de cada serviço antes de emitir notas a partir de 01/01/2027.`);

    // O Tipo de emissão da empresa define o ambiente conferido.
    const environment = asNfseEnvironment(company.nfseEnvironment);
    const environmentName = NFSE_ENVIRONMENTS[environment].label;
    if (environment === 'PRODUCTION') {
      environmentConfig('PRODUCTION').available
        ? add('ENVIRONMENT', 'Nota real habilitada', 'OK', 'A emissão de nota real está habilitada no servidor.')
        : add('ENVIRONMENT', 'Nota real habilitada', 'ERROR', NFSE_MESSAGES.PRODUCTION_UNAVAILABLE);
    }
    const compatible = await this.compatibleSeries(companyId, company.taxId, company.cityIbgeCode, environment);
    const selected = this.selectSeries(compatible);
    selected ? add('SERIES', `Série de ${environmentName}`, 'OK', `Série ${selected.seriesNumber}, próximo número ${selected.nextNumber}.`)
      : add('SERIES', `Série de ${environmentName}`, 'ERROR', environment === 'PRODUCTION' && !compatible.length ? NFSE_MESSAGES.SERIES_NOT_FOUND
        : compatible.length ? `Defina uma única série padrão de ${environmentName} em Fiscal → Séries e numeração.` : `Cadastre uma série de ${environmentName} compatível com o CNPJ e o município da empresa (número de 1 a 49999).`);

    company.simplesNationalOption === '2' ? add('CONVENIO', 'Convênio do município', 'OK', 'O MEI é dispensado da verificação de convênio do município.')
      : add('CONVENIO', 'Convênio do município', 'WARNING', 'Confirme no Portal Nacional da NFS-e se o município da empresa está habilitado para a emissão.');
    return { environment, ready: !checks.some(check => check.status === 'ERROR'), checks };
  }

  /** Read-only probe: asks for a DPS number that was never used. It proves URL, TLS, certificate and permission without consuming a number. */
  async connection(companyId: string, userId: string): Promise<ConnectionResult> {
    await requireMembershipPermission(this.database.db, userId, companyId, 'fiscal.series', 'POST /fiscal/nfse/readiness/connection', 'write');
    const [company] = await this.database.db.select({ taxId: companies.taxId, city: companies.cityIbgeCode, environment: companies.nfseEnvironment }).from(companies).where(eq(companies.id, companyId)).limit(1);
    const environment = asNfseEnvironment(company.environment);
    const compatible = await this.compatibleSeries(companyId, company.taxId, company.city, environment);
    const series = this.selectSeries(compatible);
    if (!series) throw new UnprocessableEntityException(environment === 'PRODUCTION' && !compatible.length
      ? { code: 'SERIES_NOT_FOUND', message: NFSE_MESSAGES.SERIES_NOT_FOUND }
      : { code: 'SERIES_REQUIRED', message: `Configure uma série padrão de ${NFSE_ENVIRONMENTS[environment].label} para fazer o teste de conexão.` });
    const probe = dpsLookupPath(dpsIdentifier(series.municipalityIbgeCode, series.issuerTaxIdSnapshot, series.seriesNumber, series.nextNumber.toString()));
    try {
      const response = await this.certificates.withSigningCredential(companyId, credential => this.client.call(environment, 'GET', probe, credential, undefined, undefined, true));
      const errors = nationalErrors(response.body);
      const result = (outcome: ConnectionResult['outcome'], message: string): ConnectionResult => ({ ok: outcome === 'ACCEPTED', outcome, httpStatus: response.status, probe: `GET ${probe}`, message });
      if (response.status >= 200 && response.status < 300) return result('ACCEPTED', 'Conexão, certificado e URL aceitos pelo ambiente nacional.');
      if (response.status === 401 || response.status === 403) return result('REFUSED', withSefinDetail('SEFIN_CERTIFICATE', errors));
      if (errors && response.status < 500) return result('ACCEPTED', `Conexão, certificado e URL aceitos. Resposta do ambiente nacional: ${errors}`);
      if (response.status === 404) return result('REFUSED', withSefinDetail('SEFIN_CONNECTION', errors));
      return result('UNEXPECTED', `Resposta inesperada do ambiente nacional (HTTP ${response.status}). Tente novamente; se persistir, o ambiente pode estar instável.`);
    } catch (error) {
      return { ok: false, outcome: 'UNREACHABLE', httpStatus: null, probe: `GET ${probe}`, message: error instanceof NationalTransportError || error instanceof Error ? error.message.slice(0, 600) : NFSE_MESSAGES.SEFIN_CONNECTION };
    }
  }

  private async compatibleSeries(companyId: string, taxId: string | null, city: string | null, environment: NfseEnvironment) {
    const rows = await this.database.db.select().from(nfseSeries).where(and(eq(nfseSeries.companyId, companyId), eq(nfseSeries.environment, environment), eq(nfseSeries.status, 'ACTIVE')));
    return rows.filter(row => row.issuerTaxIdSnapshot === taxId && row.municipalityIbgeCode === city);
  }

  /** Same rule the preview uses: the single default series, or the only compatible one. */
  private selectSeries(series: Array<typeof nfseSeries.$inferSelect>) {
    const defaults = series.filter(row => row.isDefault);
    return defaults.length === 1 ? defaults[0] : defaults.length === 0 && series.length === 1 ? series[0] : null;
  }
}
