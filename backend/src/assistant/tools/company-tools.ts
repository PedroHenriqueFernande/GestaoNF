// backend/src/assistant/tools/company-tools.ts
import { z } from 'zod';
import type { PermissionKey } from '@gestaonf/permissions';
import type { CompaniesService } from '../../companies/companies.service.js';
import type { CertificateService } from '../../fiscal/certificate.service.js';
import type { NfseReadinessService } from '../../fiscal/nfse-readiness.service.js';
import { formatSimplesTotalTax, normalizeSimplesTotalTax } from '../../fiscal/simples-regime.js';
import { can } from '../../permissions/actor.js';
import { brDateIn, NFSE_ENVIRONMENT_LABEL } from '../nero-format.js';
import { parseToolArgs } from './read-support.js';
import type { ReadTool } from './types.js';

/** Rótulos da tela Empresa (frontend/src/features/companies/CompanyPage.tsx:228,232). */
const SIMPLES_OPTION: Record<string, string> = { '1': '1 - Não optante', '2': '2 - MEI', '3': '3 - ME/EPP', '4': '4 - Optante pendente' };
const IBS_CBS_REGIME: Record<string, string> = { '1': 'Ambos pelo Simples Nacional', '2': 'CBS pelo Simples; IBS pelo regime regular', '3': 'Ambos pelo regime regular' };
/** Só a ME/EPP escolhe como apura o IBS e a CBS (Spec IBS/CBS 12): o Nero lembra o que falta ou o que o GestãoNF não atende. */
function ibsCbsNote(simplesOption: string | null, regime: string | null) {
  if (simplesOption !== '3' || regime === '1') return null;
  return regime ? 'Apuração não atendida pelo GestãoNF' : 'Necessário informar Ambos pelo Simples Nacional para notas a partir de 01/01/2027';
}
/** A mesma política "qualquer uma de" que NfseReadinessService.check confere. */
const READINESS_KEYS: readonly PermissionKey[] = ['sales.nfse_issue', 'sales.nfse_edit', 'fiscal.series'];
const READINESS_STATUS = { OK: 'OK', WARNING: 'Atenção', ERROR: 'Pendente' } as const;
const DAY_MS = 86_400_000;
const noArgs = z.object({}).strict();

/** CNPJ (numérico ou alfanumérico) no formato 00.000.000/0000-00. */
function formatCnpj(taxId: string | null) {
  if (!taxId) return null;
  const match = /^([A-Z0-9]{2})([A-Z0-9]{3})([A-Z0-9]{3})([A-Z0-9]{4})(\d{2})$/.exec(taxId);
  return match ? `${match[1]}.${match[2]}.${match[3]}/${match[4]}-${match[5]}` : taxId;
}

const formatPostalCode = (value: string | null) => (value && /^\d{8}$/.test(value) ? `${value.slice(0, 5)}-${value.slice(5)}` : value);

export function createCompanyTool(companies: CompaniesService, certificates: CertificateService, readiness: NfseReadinessService): ReadTool {
  return {
    kind: 'READ', name: 'consultar_empresa', permission: 'company.access',
    description: 'Dados cadastrais e fiscais da empresa desta conversa (inclusive o Tipo de emissão e, para ME/EPP, a alíquota do Simples Nacional usada nos tributos aproximados da nota), o certificado digital A1 (situação e validade) e, quando disponível, se a empresa está pronta para emitir NFS-e no ambiente do Tipo de emissão. Em Homologação as notas são de teste, sem validade jurídica. Só leitura.',
    parameters: { type: 'object', properties: {}, required: [], additionalProperties: false },
    async run(ctx, raw) {
      parseToolArgs(noArgs, raw ?? {});
      const [company, certificate] = await Promise.all([companies.get(ctx.companyId, ctx.userId), certificates.view(ctx.companyId)]);
      const certificado = certificate
        ? {
          situacao: certificate.status === 'ACTIVE' ? 'Ativo' : 'Vencido',
          validoAte: brDateIn(certificate.notAfter, ctx.timezone),
          diasParaVencer: certificate.status === 'ACTIVE' ? Math.ceil((certificate.notAfter.getTime() - Date.now()) / DAY_MS) : null,
        }
        : { situacao: 'Não cadastrado', validoAte: null, diasParaVencer: null };
      // D3: só para quem já vê a prontidão no site; o check confere a política de novo. O teste de conexão nunca é chamado.
      const check = READINESS_KEYS.some((key) => can(ctx.actor, key)) ? await readiness.check(ctx.companyId, ctx.userId) : null;
      const totalTax = normalizeSimplesTotalTax(company.simplesTotalTaxPercent);
      const ibsCbsObservation = ibsCbsNote(company.simplesNationalOption, company.simplesIbsCbsRegime);
      const empresa = {
        nomeFantasia: company.tradeName, razaoSocial: company.legalName, cnpj: formatCnpj(company.taxId), inscricaoMunicipal: company.municipalRegistration,
        email: company.email, telefone: company.phone,
        endereco: {
          logradouro: company.street, numero: company.number, complemento: company.complement, bairro: company.district,
          cep: formatPostalCode(company.postalCode), municipio: company.cityName, uf: company.stateCode,
        },
        opcaoSimples: company.simplesNationalOption ? SIMPLES_OPTION[company.simplesNationalOption] ?? company.simplesNationalOption : null,
        // Spec Alíquota D13: só leitura (alterar continua só no site). Fora da ME/EPP o valor guardado é ignorado (D8).
        aliquotaSimples: company.simplesNationalOption === '3' ? (totalTax ? formatSimplesTotalTax(totalTax) : 'não informada') : null,
        // Spec Anexo IV D10/D15: só leitura e só da ME/EPP; MEI não tem Fator R, então a chave some.
        ...(company.simplesNationalOption === '3' ? { anexoFatorR: company.fatorRAnnex ? `Anexo ${company.fatorRAnnex}` : 'não informado' } : {}),
        apuracaoIbsCbs: company.simplesIbsCbsRegime ? IBS_CBS_REGIME[company.simplesIbsCbsRegime] ?? company.simplesIbsCbsRegime : null,
        ...(ibsCbsObservation ? { observacaoIbsCbs: ibsCbsObservation } : {}),
        tipoEmissao: NFSE_ENVIRONMENT_LABEL[company.nfseEnvironment] ?? company.nfseEnvironment,
        temLogo: company.logoId !== null,
      };
      const ambiente = check ? NFSE_ENVIRONMENT_LABEL[check.environment] : null;
      const prontidao = check && {
        ambiente, pronto: check.ready,
        itens: check.checks.map((item) => ({ item: item.label, situacao: READINESS_STATUS[item.status], mensagem: item.message })),
      };
      return {
        output: { empresa, certificado, ...(prontidao ? { prontidao } : {}) },
        memory: `Dados da empresa consultados; certificado ${certificado.situacao.toLowerCase()}; pronta para emitir: ${check ? `${check.ready ? 'sim' : 'não'} (${ambiente?.toLowerCase()})` : 'não consultado'}.`,
      };
    },
  };
}
