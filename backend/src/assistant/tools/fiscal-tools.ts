// backend/src/assistant/tools/fiscal-tools.ts
import { z } from 'zod';
import type { CompaniesService } from '../../companies/companies.service.js';
import { TAX_SUGGESTION_NOTICE, type FiscalService, type TaxRevisionRow } from '../../fiscal/fiscal.service.js';
import { formatSimplesTotalTax } from '../../fiscal/simples-regime.js';
import { brDate, brDateIn, NFSE_ENVIRONMENT_LABEL } from '../nero-format.js';
import { optionalSearch, parseToolArgs, truncate } from './read-support.js';
import type { ReadTool } from './types.js';

const LIMIT = 10;
const ENVIRONMENT = { HOMOLOGACAO: 'HOMOLOGATION', PRODUCAO: 'PRODUCTION', TODOS: undefined } as const;
const SCOPE_LABEL: Record<string, string> = { COMPANY: 'Empresa', SERVICE: 'Serviço', SERVICE_MUNICIPALITY: 'Serviço e município' };
const STATUS_FILTER = { ATIVAS: 'ACTIVE', INATIVAS: 'INACTIVE', TODAS: null } as const;

const seriesArgs = z.object({ ambiente: z.enum(['HOMOLOGACAO', 'PRODUCAO', 'TODOS']), numero_serie: z.number().int().min(1).max(49999).nullable() }).strict();
const taxArgs = z.object({ situacao: z.enum(['ATIVAS', 'INATIVAS', 'TODAS']), busca: optionalSearch(100) }).strict();

export function createSeriesTool(fiscal: FiscalService, companies: CompaniesService): ReadTool {
  return {
    kind: 'READ', name: 'consultar_series', permission: 'fiscal.series',
    description: 'Séries da nota fiscal (DPS) da empresa desta conversa: série padrão, próximo número, situação e se a série é compatível com o CNPJ e o município atuais. Com numero_serie, traz também se a série está travada e os últimos ajustes de numeração com autor. Só leitura.',
    parameters: {
      type: 'object',
      properties: {
        ambiente: { type: 'string', enum: ['HOMOLOGACAO', 'PRODUCAO', 'TODOS'] },
        numero_serie: { type: ['integer', 'null'], description: 'Número da série (1 a 49999) para ver detalhes; null lista todas.' },
      },
      required: ['ambiente', 'numero_serie'], additionalProperties: false,
    },
    async run(ctx, raw) {
      const args = parseToolArgs(seriesArgs, raw);
      const [rows, company] = await Promise.all([fiscal.listSeries(ctx.companyId, ENVIRONMENT[args.ambiente]), companies.get(ctx.companyId, ctx.userId)]);
      const selected = (args.numero_serie === null ? rows : rows.filter((row) => row.seriesNumber === args.numero_serie))
        .sort((a, b) => Number(b.isDefault) - Number(a.isDefault) || a.environment.localeCompare(b.environment) || a.seriesNumber - b.seriesNumber);
      const series: Array<Record<string, unknown>> = [];
      for (const row of selected.slice(0, LIMIT)) {
        const base = {
          numero: row.seriesNumber, ambiente: NFSE_ENVIRONMENT_LABEL[row.environment] ?? row.environment, padrao: row.isDefault,
          situacao: row.status === 'ACTIVE' ? 'Ativa' : 'Inativa', proximoNumero: row.nextNumber, numeroInicial: row.initialNumber,
          compativelComCadastro: row.issuerTaxIdSnapshot === company.taxId && row.municipalityIbgeCode === company.cityIbgeCode,
        };
        if (args.numero_serie === null) { series.push(base); continue; }
        const detail = await fiscal.getSeries(ctx.companyId, row.id);
        series.push({
          ...base, travada: detail.locked,
          ajustes: detail.adjustments.slice(0, 5).map((item) => ({
            data: brDateIn(item.createdAt, ctx.timezone), de: item.oldNextNumber, para: item.newNextNumber, motivo: item.reason, autor: item.actorName,
          })),
        });
      }
      // Só dá para falar da padrão de homologação se as séries consultadas incluem esse ambiente; prefere a compatível com o cadastro.
      const homologationDefaults = rows.filter((row) => row.environment === 'HOMOLOGATION' && row.isDefault && row.status === 'ACTIVE');
      const homologationDefault = homologationDefaults.find((row) => row.issuerTaxIdSnapshot === company.taxId && row.municipalityIbgeCode === company.cityIbgeCode) ?? homologationDefaults[0];
      const homologationNote = args.ambiente === 'PRODUCAO' ? 'não consultado' : homologationDefault ? String(homologationDefault.seriesNumber) : 'nenhuma';
      return {
        output: { series, total: selected.length, mais: Math.max(0, selected.length - series.length) },
        memory: `Séries consultadas: ${selected.length}; padrão de homologação ${homologationNote}.`,
      };
    },
  };
}

const percent = (value: string | null) => (value === null ? 'não informado' : `${Number(value).toLocaleString('pt-BR', { maximumFractionDigits: 4 })}%`);

function revisionView(row: TaxRevisionRow | null) {
  if (!row) return null;
  return {
    vigenteDesde: brDate(row.effectiveFrom), iss: percent(row.issRatePercent), inss: percent(row.inssRatePercent),
    // Spec Anexo IV D9/D15: alíquota do Simples do controle, no mesmo formato da empresa (duas casas).
    aliquotaSimples: row.simplesTotalTaxPercent === null ? 'não informado' : formatSimplesTotalTax(row.simplesTotalTaxPercent),
    retencaoIssSugerida: row.issWithholdingSuggestion === null ? 'não informado' : row.issWithholdingSuggestion ? 'Sim' : 'Não',
    observacoes: row.notes ? truncate(row.notes, 200) : null,
  };
}

export function createTaxProfilesTool(fiscal: FiscalService, companies: CompaniesService): ReadTool {
  return {
    kind: 'READ', name: 'consultar_tributacao', permission: 'fiscal.tax',
    description: 'Regras de tributação da empresa desta conversa, com a revisão vigente hoje (alíquotas sugeridas e retenção de ISS sugerida) e a próxima revisão agendada. São sugestões comerciais. Só leitura.',
    parameters: {
      type: 'object',
      properties: {
        situacao: { type: 'string', enum: ['ATIVAS', 'INATIVAS', 'TODAS'] },
        busca: { type: ['string', 'null'], description: 'Parte do nome da regra ou do serviço; null lista as primeiras.' },
      },
      required: ['situacao', 'busca'], additionalProperties: false,
    },
    async run(ctx, raw) {
      const args = parseToolArgs(taxArgs, raw);
      const [profiles, company] = await Promise.all([fiscal.taxProfilesOverview(ctx.companyId, ctx.today), companies.get(ctx.companyId, ctx.userId)]);
      const status = STATUS_FILTER[args.situacao];
      const needle = args.busca?.toLocaleLowerCase('pt-BR') ?? null;
      const matched = profiles.filter((profile) => (!status || profile.status === status)
        && (!needle || `${profile.name} ${profile.serviceName ?? ''}`.toLocaleLowerCase('pt-BR').includes(needle)));
      const regras = matched.slice(0, LIMIT).map((profile) => ({
        nome: profile.name, alcance: SCOPE_LABEL[profile.scope] ?? profile.scope, servico: profile.serviceName,
        municipio: profile.municipalityIbgeCode === null ? null
          : profile.municipalityIbgeCode === company.cityIbgeCode ? company.cityName ?? profile.municipalityIbgeCode : profile.municipalityIbgeCode,
        padrao: profile.isDefault, situacao: profile.status === 'ACTIVE' ? 'Ativa' : 'Inativa',
        vigente: revisionView(profile.current), proxima: revisionView(profile.next),
      }));
      return {
        output: { regras, total: matched.length, mais: Math.max(0, matched.length - regras.length), aviso: TAX_SUGGESTION_NOTICE },
        memory: `Regras de tributação consultadas: ${matched.length} (${matched.filter((profile) => profile.status === 'ACTIVE').length} ativas).`,
      };
    },
  };
}
