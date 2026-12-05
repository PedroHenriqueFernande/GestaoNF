import { Inject, Injectable } from '@nestjs/common';
import { companies } from '@gestaonf/database/schema';
import { eq, inArray } from 'drizzle-orm';
import { DatabaseService } from '../database/database.module.js';
import type { Actor } from '../permissions/actor.js';
import { ReportsReadService } from './reports-read.service.js';
import { reportFilename, reportPdfDefinitions, type PdfSummaryItem } from './report-pdf-definitions.js';
import { formatCell, renderReportPdf } from './reports-pdf.js';
import type { ReportInput, ReportType } from './reports.schemas.js';

export const reportsPdfMaxRows = () => Number(process.env.REPORTS_PDF_MAX_ROWS) || 5000;
type SummaryDefinition = { summary: PdfSummaryItem[] };

/** Indicadores do PDF: mesmos da tela; valor nulo é omitido (ex.: recebido/pendente com filtro de serviço), exceto onde há texto próprio. */
export function buildSummary(definition: SummaryDefinition, summary: Record<string, unknown>, timezone: string) {
  return definition.summary.flatMap((item) => {
    const value = summary[item.key];
    if (value === null || value === undefined) return item.empty ? [{ label: item.label, value: item.empty }] : [];
    return [{ label: item.label, value: formatCell(value, item.format, timezone) }];
  });
}

/** Fuso do cabeçalho quando as empresas do relatório consolidado têm fusos diferentes. */
const DEFAULT_TIMEZONE = 'America/Sao_Paulo';
const brDate = (value: string) => value.split('-').reverse().join('/');

@Injectable()
export class ReportsPdfService {
  constructor(@Inject(DatabaseService) private readonly database: DatabaseService, @Inject(ReportsReadService) private readonly reader: ReportsReadService) {}

  async create(actor: Actor, type: ReportType, input: ReportInput, entry: string) {
    const maxRows = reportsPdfMaxRows();
    const data = await this.reader.readAll(actor, type, input, maxRows, entry);
    const [company] = await this.database.db.select({ name: companies.tradeName }).from(companies).where(eq(companies.id, actor.companyId)).limit(1);
    return this.render(type, input, data, company?.name ?? '');
  }

  /** PDF consolidado: as mesmas linhas, o mesmo resumo e as mesmas empresas da consulta com a versão recebida. */
  async createOverview(actors: readonly Actor[], mode: 'all' | 'explicit', type: ReportType, input: ReportInput, scopeVersion: string, entry: string) {
    const exportActors = this.reader.authorizeOverviewExport(actors, mode, type, input, scopeVersion, entry);
    const data = await this.reader.readAllFor(exportActors, true, type, input, reportsPdfMaxRows());
    const names = await this.database.db.select({ name: companies.tradeName }).from(companies).where(inArray(companies.id, data.companyIds));
    const context = names.length === 1 ? names[0].name : mode === 'all' ? 'Todas as empresas' : `${names.length} empresas selecionadas`;
    return this.render(type, input, data, context);
  }

  private async render(type: ReportType, input: ReportInput, data: Awaited<ReturnType<ReportsReadService['readAllFor']>>, companyName: string) {
    const definition = reportPdfDefinitions[type];
    const timezone = data.timezone ?? DEFAULT_TIMEZONE;
    const buffer = await renderReportPdf({
      title: definition.title,
      companyName,
      periodLabel: input.from && input.to ? `Período: ${brDate(input.from)} a ${brDate(input.to)}` : 'Todos os registros',
      generatedAt: new Date(),
      timezone,
      summary: buildSummary(definition, data.summary, timezone),
      columns: definition.columns,
      rows: data.rows,
    });
    return { buffer, filename: reportFilename(type, input.from, input.to) };
  }
}
