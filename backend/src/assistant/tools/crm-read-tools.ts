// backend/src/assistant/tools/crm-read-tools.ts
import { crmOpportunities } from '@gestaonf/database/schema';
import { and, eq, inArray } from 'drizzle-orm';
import { z } from 'zod';
import { listSchema } from '../../crm/crm.schemas.js';
import type { LeadsService } from '../../crm/leads.service.js';
import { meetingListSchema } from '../../crm/meeting.schemas.js';
import type { MeetingsService } from '../../crm/meetings.service.js';
import type { OpportunitiesService } from '../../crm/opportunities.service.js';
import type { Db } from '../db-types.js';
import { AGENDA_PERIODS, agendaDays, formatEnd, formatStart, localInstant } from './local-time.js';
import { parseToolArgs } from './read-support.js';
import type { ReadTool } from './types.js';

/** Situação comercial da negociação, como aparece no CRM. */
export const OPPORTUNITY_STATUS_LABEL: Record<string, string> = {
  NEW: 'nova', CONTACTING: 'em contato', QUALIFIED: 'qualificada', DISQUALIFIED: 'desqualificada', LOST: 'perdida', WON: 'ganha',
};
/** Situação da reunião em português, nos dois sentidos (argumento do Nero ↔ banco). */
const MEETING_STATUS = { AGENDADA: 'SCHEDULED', REALIZADA: 'COMPLETED', CANCELADA: 'CANCELED', NAO_COMPARECEU: 'NO_SHOW' } as const;
export const MEETING_STATUS_LABEL: Record<string, string> = { SCHEDULED: 'agendada', COMPLETED: 'realizada', CANCELED: 'cancelada', NO_SHOW: 'não compareceu' };
const found = (count: number) => `${count} ${count === 1 ? 'encontrado' : 'encontrados'}`;

const leadSearchArgs = z.object({ busca: z.string().trim().min(1).max(200) }).strict();

export function createLeadSearchTool(leads: LeadsService, opportunities: OpportunitiesService): ReadTool {
  return {
    kind: 'READ', name: 'buscar_leads', permission: 'crm.access',
    description: 'Busca leads do CRM da empresa atual por nome, organização, telefone, e-mail ou CPF/CNPJ, com até 5 negociações de cada. Use antes de cadastrar lead ou marcar reunião. Se houver mais de um parecido, pergunte qual, mostrando nome e telefone ou e-mail.',
    parameters: {
      type: 'object',
      properties: { busca: { type: 'string', description: 'Nome, organização, telefone, e-mail ou CPF/CNPJ citado pelo usuário.' } },
      required: ['busca'], additionalProperties: false,
    },
    async run(ctx, raw) {
      const args = parseToolArgs(leadSearchArgs, raw);
      const crm = { companyId: ctx.companyId, userId: ctx.userId };
      const result = await leads.list(crm, listSchema.parse({ search: args.busca, limit: 10 }));
      const rows = await Promise.all(result.items.map(async (lead) => {
        const deals = await opportunities.list(crm, listSchema.parse({ contactId: lead.id, limit: 5 }));
        return {
          id: lead.id, nome: lead.name, organizacao: lead.organizationName, telefone: lead.phone, email: lead.email,
          negociacoes: deals.items.map((deal) => ({ id: deal.id, titulo: deal.title, situacao: OPPORTUNITY_STATUS_LABEL[deal.commercialStatus] ?? deal.commercialStatus })),
        };
      }));
      return {
        output: { total: result.total, leads: rows },
        memory: `Busca de leads por "${args.busca}": ${found(result.total)}.`,
      };
    },
  };
}

const agendaArgs = z.object({
  periodo: z.enum(AGENDA_PERIODS), data: z.iso.date().nullable(), escopo: z.enum(['MINHA', 'TODAS']),
  situacao: z.enum(['AGENDADA', 'REALIZADA', 'CANCELADA', 'NAO_COMPARECEU']).nullable(),
}).strict();

export function createAgendaTool(db: Db, meetings: MeetingsService): ReadTool {
  return {
    kind: 'READ', name: 'consultar_agenda', permission: 'agenda.access',
    description: 'Lista as reuniões da empresa atual num período, no horário da empresa. Use para "minha agenda", "reuniões de amanhã", horários livres e para achar a reunião antes de remarcar, desmarcar ou registrar resultado. Mostra até 20, ordenadas pelo início.',
    parameters: {
      type: 'object',
      properties: {
        periodo: { type: 'string', enum: [...AGENDA_PERIODS], description: 'HOJE, AMANHA, ESTA_SEMANA (segunda a domingo), PROXIMOS_7_DIAS (a partir de hoje) ou DATA.' },
        data: { type: ['string', 'null'], description: 'AAAA-MM-DD, obrigatória quando periodo = DATA; senão null.' },
        escopo: { type: 'string', enum: ['MINHA', 'TODAS'], description: 'MINHA = reuniões em que o usuário é responsável; TODAS = de toda a empresa.' },
        situacao: { type: ['string', 'null'], enum: ['AGENDADA', 'REALIZADA', 'CANCELADA', 'NAO_COMPARECEU', null], description: 'Filtra pela situação; null = todas.' },
      },
      required: ['periodo', 'data', 'escopo', 'situacao'], additionalProperties: false,
    },
    async run(ctx, raw) {
      // `data` já passou por z.iso.date(): só datas de calendário válidas chegam a localInstant.
      const args = parseToolArgs(agendaArgs, raw);
      const days = agendaDays(args.periodo, args.data, ctx.today);
      const from = await localInstant(db, days.first, '00:00', ctx.timezone);
      const to = await localInstant(db, days.afterLast, '00:00', ctx.timezone);
      const page = await meetings.list({ companyId: ctx.companyId, userId: ctx.userId }, meetingListSchema.parse({
        from: from.toISOString(), to: to.toISOString(), limit: 20,
        assignedUserId: args.escopo === 'MINHA' ? ctx.userId : undefined, status: args.situacao ? MEETING_STATUS[args.situacao] : undefined,
      }));
      const dealIds = [...new Set(page.items.map((item) => item.opportunityId).filter((id): id is string => !!id))];
      const deals = dealIds.length ? await db.select({ id: crmOpportunities.id, title: crmOpportunities.title }).from(crmOpportunities)
        .where(and(eq(crmOpportunities.companyId, ctx.companyId), inArray(crmOpportunities.id, dealIds))) : [];
      const titles = new Map(deals.map((deal) => [deal.id, deal.title]));
      const reunioes = page.items.map((item) => ({
        id: item.id, lead: item.lead.name, negociacao: item.opportunityId ? titles.get(item.opportunityId) ?? null : null, responsavel: item.responsible.name,
        inicio: formatStart(item.startsAt, ctx.timezone), fim: formatEnd(item.startsAt, item.endsAt, ctx.timezone),
        situacao: MEETING_STATUS_LABEL[item.status] ?? item.status, link: item.meetingUrl,
      }));
      return {
        output: { total: page.total, periodo: days.label, reunioes },
        memory: `Agenda de ${days.label} (${args.escopo === 'MINHA' ? 'minha' : 'todas'}): ${page.total} ${page.total === 1 ? 'reunião' : 'reuniões'}.`,
      };
    },
  };
}

export function createResponsiblesTool(meetings: MeetingsService): ReadTool {
  return {
    kind: 'READ', name: 'listar_responsaveis', permission: 'agenda.access',
    description: 'Lista os usuários ativos da empresa atual que podem ser responsáveis por reunião. Use quando o usuário citar outra pessoa como responsável; se o nome for ambíguo, pergunte qual.',
    parameters: { type: 'object', properties: {}, required: [], additionalProperties: false },
    async run(ctx, raw) {
      parseToolArgs(z.object({}).strict(), raw);
      const { items } = await meetings.responsibles({ companyId: ctx.companyId, userId: ctx.userId });
      return { output: { usuarios: items.map((user) => ({ id: user.id, nome: user.name })) }, memory: 'Lista de responsáveis consultada.' };
    },
  };
}
