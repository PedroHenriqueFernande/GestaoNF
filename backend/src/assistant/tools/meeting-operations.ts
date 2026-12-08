// backend/src/assistant/tools/meeting-operations.ts
import { BadRequestException, ConflictException, NotFoundException } from '@nestjs/common';
import { crmContacts, crmMeetings, crmOpportunities, users } from '@gestaonf/database/schema';
import { and, eq, inArray, isNull, not } from 'drizzle-orm';
import { z } from 'zod';
import type { CrmTx } from '../../crm/crm-normalization.js';
import { createdByThisTransaction, touchedByThisTransaction } from '../../crm/crm-transaction.js';
import { createMeetingSchema, meetingStatusSchema, rescheduleMeetingSchema } from '../../crm/meeting.schemas.js';
import type { MeetingReminderService } from '../../crm/meeting-reminder.service.js';
import type { MeetingConflict, MeetingContext, MeetingsService } from '../../crm/meetings.service.js';
import type { DbExecutor } from '../db-types.js';
import type { ExecutionContext } from '../execution-context.js';
import { brDate } from '../nero-format.js';
import { addMinutes, formatDay, formatStart, formatWindow, localInstant, localParts, localTime } from './local-time.js';
import { truncate } from './read-support.js';
import type { WriteOperation } from './types.js';
import { optionalField, VERSION_CONFLICT_MESSAGE } from './write-support.js';

/** Mensagens das regras do Nero para reuniões (Spec seção 13). */
export const MEETING_MESSAGES = {
  manyDeals: 'Esse lead tem mais de uma negociação. Diga qual delas devo vincular à reunião.',
  past: 'Esse horário já passou. Informe uma data e hora futuras.',
  duration: 'Informe a duração ou o horário de término da reunião.',
  endBeforeStart: 'O término deve ser depois do início, no mesmo dia.',
  durationRange: 'A reunião deve durar de 5 minutos a 12 horas.',
  endOrDuration: 'Informe só o término ou só a duração.',
  notScheduled: 'Pelo WhatsApp só consigo remarcar, desmarcar ou registrar o resultado de reuniões agendadas. Para mudar uma reunião já encerrada, use o GestãoNF.',
  notStarted: 'Essa reunião ainda não começou. Registre o resultado depois do horário de início.',
  sameTimes: 'Os horários informados já são os atuais.',
  batchOverlap: 'Duas reuniões desta proposta ficariam no mesmo horário para o mesmo responsável. Ajuste os horários e tente de novo.',
} as const;

const MIN_MINUTES = 5, MAX_MINUTES = 720;
const windowFields = {
  data: z.iso.date(), inicio: localTime, fim: optionalField(localTime),
  duracao_minutos: optionalField(z.number().int().min(MIN_MINUTES).max(MAX_MINUTES)),
};
type WindowArgs = { data: string; inicio: string; fim?: string; duracao_minutos?: number };
const oneEnd = (args: WindowArgs) => args.fim === undefined || args.duracao_minutos === undefined;

/** Autoria NERO nos eventos e no histórico da reunião (D14). */
export const neroMeetingContext = (ctx: ExecutionContext, idempotencyKey: string): MeetingContext =>
  ({ companyId: ctx.companyId, userId: ctx.userId, actorType: 'NERO', causeReference: `nero:${idempotencyKey}` });

/**
 * Início e término a partir da hora local da empresa (Spec seção 9). Sem término nem duração, usa `keepMinutes` (remarcar mantém a duração).
 * Recusa início no passado (D8): roda no ensaio e de novo na confirmação.
 */
export async function resolveWindow(tx: DbExecutor, timezone: string, args: WindowArgs, keepMinutes?: number) {
  const startsAt = await localInstant(tx, args.data, args.inicio, timezone);
  if (startsAt.getTime() <= Date.now()) throw new BadRequestException(MEETING_MESSAGES.past);
  let endsAt: Date;
  if (args.fim !== undefined) {
    if (args.fim <= args.inicio) throw new BadRequestException(MEETING_MESSAGES.endBeforeStart);
    endsAt = await localInstant(tx, args.data, args.fim, timezone);
  } else if (args.duracao_minutos !== undefined) endsAt = addMinutes(startsAt, args.duracao_minutos);
  else if (keepMinutes !== undefined) endsAt = addMinutes(startsAt, keepMinutes);
  else throw new BadRequestException(MEETING_MESSAGES.duration);
  const minutes = (endsAt.getTime() - startsAt.getTime()) / 60_000;
  if (minutes < MIN_MINUTES || minutes > MAX_MINUTES) throw new BadRequestException(MEETING_MESSAGES.durationRange);
  return { startsAt, endsAt };
}

/** RN-05, único lugar: informada usa; null fica sem; omitida vincula a única não arquivada, ou pede escolha se houver várias. */
export async function resolveOpportunity(tx: DbExecutor, companyId: string, contactId: string, requested: string | null | undefined) {
  if (requested !== undefined) return requested;
  const deals = await tx.select({ id: crmOpportunities.id }).from(crmOpportunities)
    .where(and(eq(crmOpportunities.companyId, companyId), eq(crmOpportunities.contactId, contactId), isNull(crmOpportunities.archivedAt))).limit(2);
  if (deals.length > 1) throw new BadRequestException(MEETING_MESSAGES.manyDeals);
  return deals[0]?.id ?? null;
}

/** Reunião da empresa da conversa com nomes do lead, do responsável e título da negociação, para o resumo. */
export async function meetingView(tx: DbExecutor, companyId: string, id: string) {
  const [row] = await tx.select({ meeting: crmMeetings, lead: crmContacts.name, responsible: users.name, deal: crmOpportunities.title }).from(crmMeetings)
    .innerJoin(crmContacts, and(eq(crmContacts.companyId, crmMeetings.companyId), eq(crmContacts.id, crmMeetings.contactId)))
    .innerJoin(users, eq(users.id, crmMeetings.assignedUserId))
    .leftJoin(crmOpportunities, and(eq(crmOpportunities.companyId, crmMeetings.companyId), eq(crmOpportunities.id, crmMeetings.opportunityId)))
    .where(and(eq(crmMeetings.companyId, companyId), eq(crmMeetings.id, id))).limit(1);
  if (!row) throw new NotFoundException('Reunião não encontrada');
  return row;
}

/**
 * Decisão do Pedro: duas reuniões do mesmo responsável na mesma proposta que se sobrepõem são recusadas (nada de aviso nem gravação).
 * Conflito interno = reunião criada ou alterada pela própria transação do lote (`xmin`). Os demais, inclusive os de
 * transações concorrentes, são externos: aparecem no resumo e entram no `confirmationKey`.
 */
async function externalConflicts(tx: DbExecutor, companyId: string, conflicts: MeetingConflict[]) {
  if (!conflicts.length) return conflicts;
  const [internal] = await tx.select({ id: crmMeetings.id }).from(crmMeetings)
    .where(and(eq(crmMeetings.companyId, companyId), inArray(crmMeetings.id, conflicts.map((item) => item.id)), touchedByThisTransaction(crmMeetings))).limit(1);
  if (internal) throw new BadRequestException(MEETING_MESSAGES.batchOverlap);
  return conflicts;
}

/** Negociação no `confirmationKey`: uma criada pelo próprio lote (INV-3) ganharia outro id na confirmação, então entra como "do lote". */
async function opportunityKey(tx: DbExecutor, companyId: string, opportunityId: string | null) {
  if (!opportunityId) return 'nenhuma';
  const [existing] = await tx.select({ id: crmOpportunities.id }).from(crmOpportunities)
    .where(and(eq(crmOpportunities.companyId, companyId), eq(crmOpportunities.id, opportunityId), not(createdByThisTransaction(crmOpportunities, crmOpportunities.createdAt)))).limit(1);
  return existing ? opportunityId : 'do-lote';
}

/** Aviso de conflito só com horários, como no site (Spec seção 10). */
export function conflictWarning(responsible: string, conflicts: MeetingConflict[], startsAt: Date, timezone: string) {
  if (!conflicts.length) return '';
  const day = localParts(startsAt, timezone).date;
  const sameDay = conflicts.every((item) => localParts(item.startsAt, timezone).date === day && localParts(item.endsAt, timezone).date === day);
  const ranges = conflicts.map((item) => sameDay
    ? `das ${localParts(item.startsAt, timezone).time} às ${localParts(item.endsAt, timezone).time}`
    : `de ${formatStart(item.startsAt, timezone)} a ${formatStart(item.endsAt, timezone)}`);
  return ` · ⚠️ ${responsible} já tem compromisso ${ranges.join(' e ')}${sameDay ? ' nesse dia' : ''}`;
}
export const conflictKey = (conflicts: MeetingConflict[]) => `conflitos:${conflicts.map((item) => item.id).sort().join(',')}`;
const asConflicts = (value: unknown): MeetingConflict[] => ((value ?? []) as { id: string; startsAt: string | Date; endsAt: string | Date }[])
  .map((item) => ({ id: item.id, startsAt: new Date(item.startsAt), endsAt: new Date(item.endsAt) }));

const createArgs = z.object({
  lead: z.uuid(), negociacao_id: z.uuid().nullable().optional(), responsavel_id: optionalField(z.uuid()),
  ...windowFields, link: optionalField(z.url({ protocol: /^https?$/ }).max(2000)),
}).strict()
  .refine((args) => args.fim !== undefined || args.duracao_minutos !== undefined, { message: MEETING_MESSAGES.duration, path: ['duracao_minutos'] })
  .refine(oneEnd, { message: MEETING_MESSAGES.endOrDuration, path: ['fim'] });
type CreateArgs = z.output<typeof createArgs>;

/** Marcar reunião pelo Nero (RN-04 a RN-08, RN-11, D7 a D9, D11, D12). */
export function createMeetingOperation(meetings: MeetingsService, reminders: MeetingReminderService): WriteOperation<CreateArgs> {
  return {
    kind: 'WRITE', name: 'criar_reuniao', permission: 'agenda.manage', versionScope: 'meeting',
    description: 'Marca reunião com um lead, no horário local da empresa. dados: {"lead": id vindo de buscar_leads (ou {"$ref": n} de criar_lead no mesmo lote), "negociacao_id": id (omita quando o lead tem uma só; null = sem negociação), "responsavel_id": id vindo de listar_responsaveis (omita = quem pede), "data": "AAAA-MM-DD", "inicio": "HH:MM", "fim": "HH:MM" ou "duracao_minutos": 5 a 720 (exatamente um dos dois), "link": URL opcional}. Conflitos e qualificação da negociação aparecem no resumo; não decida nem comente por conta própria.',
    schema: createArgs,
    summarize: () => 'Marcar reunião',
    async execute(tx, ctx, args, options) {
      const { startsAt, endsAt } = await resolveWindow(tx, ctx.timezone, args);
      const opportunityId = await resolveOpportunity(tx, ctx.companyId, args.lead, args.negociacao_id);
      // ActionService fornece a transação do lote a toda operação WRITE; tudo abaixo usa só ela (D5).
      const result = await meetings.createInTx(tx as CrmTx, neroMeetingContext(ctx, options.idempotencyKey), createMeetingSchema.parse({
        contactId: args.lead, opportunityId, assignedUserId: args.responsavel_id, startsAt: startsAt.toISOString(), endsAt: endsAt.toISOString(),
        timezone: ctx.timezone, meetingUrl: args.link, participants: [], allowConflict: true,
      }), options.idempotencyKey);
      const meetingId = String(result.meetingId), qualified = result.opportunityQualified === true;
      const conflicts = await externalConflicts(tx, ctx.companyId, asConflicts(result.conflicts));
      const view = await meetingView(tx, ctx.companyId, meetingId);
      const minutes = await reminders.ruleMinutes(tx as CrmTx, view.meeting);
      const summary = [
        `Reunião com ${view.lead} (${view.deal ? `negociação: ${view.deal}` : 'sem negociação'})`,
        formatWindow(startsAt, endsAt, ctx.timezone), `responsável: ${view.responsible}`,
        minutes.length ? `lembrete ${minutes.join(', ')} min antes` : 'sem lembrete',
        ...(view.meeting.meetingUrl ? [`link: ${view.meeting.meetingUrl}`] : []),
      ].join(' — ') + (qualified && view.deal ? ` · A negociação ${view.deal} passará para Qualificada.` : '')
        + conflictWarning(view.responsible, conflicts, startsAt, ctx.timezone);
      return {
        entityId: meetingId, label: `Reunião com ${view.lead} em ${brDate(localParts(startsAt, ctx.timezone).date)}`, summary,
        confirmationKey: `negociacao:${await opportunityKey(tx, ctx.companyId, opportunityId)}|qualifica:${qualified ? 's' : 'n'}|${conflictKey(conflicts)}`,
        logs: [{ event: 'nero_crm_meeting_created', companyId: ctx.companyId, userId: ctx.userId, meetingId }],
      };
    },
  };
}

/** Reunião da empresa com a versão lida no ensaio; na confirmação, recusa se a versão mudou (INV-4). */
export async function versionedMeeting(tx: DbExecutor, ctx: ExecutionContext, id: string, expectedVersion: string | undefined) {
  const view = await meetingView(tx, ctx.companyId, id);
  const version = String(view.meeting.version);
  if (expectedVersion !== undefined && expectedVersion !== version) throw new ConflictException(VERSION_CONFLICT_MESSAGE);
  return { view, version };
}

const rescheduleArgs = z.object({ reuniao_id: z.uuid(), ...windowFields }).strict()
  .refine(oneEnd, { message: MEETING_MESSAGES.endOrDuration, path: ['fim'] });
type RescheduleArgs = z.output<typeof rescheduleArgs>;

/** Remarcar pelo Nero (RN-07, D7 a D9): sem término nem duração, mantém a duração original. */
export function rescheduleMeetingOperation(meetings: MeetingsService): WriteOperation<RescheduleArgs> {
  return {
    kind: 'WRITE', name: 'remarcar_reuniao', permission: 'agenda.manage', versionScope: 'meeting', requiresVersion: true,
    versionKey: (args) => args.reuniao_id,
    description: 'Muda data e horário de uma reunião agendada (mantém lead, negociação, responsável, link e lembretes). dados: {"reuniao_id": id vindo de consultar_agenda, "data": "AAAA-MM-DD", "inicio": "HH:MM", "fim": "HH:MM" ou "duracao_minutos": 5 a 720 (omita os dois para manter a duração)}.',
    schema: rescheduleArgs,
    summarize: () => 'Remarcar reunião',
    async execute(tx, ctx, args, options) {
      const { view, version } = await versionedMeeting(tx, ctx, args.reuniao_id, options.expectedVersion);
      requireScheduled(view.meeting);
      const old = view.meeting;
      const keep = Math.round((old.endsAt.getTime() - old.startsAt.getTime()) / 60_000);
      const { startsAt, endsAt } = await resolveWindow(tx, ctx.timezone, args, keep);
      // Horários iguais são recusados aqui: o domínio devolveria cedo, sem consultar a disponibilidade, e o resumo mentiria sobre conflitos.
      if (startsAt.getTime() === old.startsAt.getTime() && endsAt.getTime() === old.endsAt.getTime()) throw new BadRequestException(MEETING_MESSAGES.sameTimes);
      // ActionService fornece a transação do lote a toda operação WRITE; tudo abaixo usa só ela (D5).
      const moved = await meetings.rescheduleInTx(tx as CrmTx, neroMeetingContext(ctx, options.idempotencyKey), old.id, rescheduleMeetingSchema.parse({
        expectedVersion: old.version, startsAt: startsAt.toISOString(), endsAt: endsAt.toISOString(), timezone: ctx.timezone, allowConflict: true,
      }));
      const conflicts = await externalConflicts(tx, ctx.companyId, moved.conflicts);
      const after = formatWindow(startsAt, endsAt, ctx.timezone);
      return {
        entityId: old.id, label: `Reunião com ${view.lead} remarcada para ${after}`, version, versionKey: old.id,
        summary: `Remarcar reunião com ${view.lead}: ${formatWindow(old.startsAt, old.endsAt, ctx.timezone)} → ${after}${conflictWarning(view.responsible, conflicts, startsAt, ctx.timezone)}`,
        confirmationKey: conflictKey(conflicts),
        logs: [{ event: 'nero_crm_meeting_rescheduled', companyId: ctx.companyId, userId: ctx.userId, meetingId: old.id }],
      };
    },
  };
}

type MeetingRow = Awaited<ReturnType<typeof meetingView>>['meeting'];
/** D13: pelo WhatsApp, desmarcar e registrar resultado só valem para reunião agendada. */
function requireScheduled(meeting: MeetingRow) {
  if (meeting.status !== 'SCHEDULED') throw new BadRequestException(MEETING_MESSAGES.notScheduled);
}

const cancelArgs = z.object({ reuniao_id: z.uuid(), motivo: optionalField(z.string().trim().min(1).max(1000)) }).strict();
type CancelArgs = z.output<typeof cancelArgs>;

/** Desmarcar pelo Nero (RN-09, D13). */
export function cancelMeetingOperation(meetings: MeetingsService): WriteOperation<CancelArgs> {
  return {
    kind: 'WRITE', name: 'desmarcar_reuniao', permission: 'agenda.manage', versionScope: 'meeting', requiresVersion: true,
    versionKey: (args) => args.reuniao_id,
    description: 'Desmarca (cancela) uma reunião agendada e os lembretes dela. dados: {"reuniao_id": id vindo de consultar_agenda, "motivo": "texto opcional"}.',
    schema: cancelArgs,
    summarize: () => 'Desmarcar reunião',
    async execute(tx, ctx, args, options) {
      const { view, version } = await versionedMeeting(tx, ctx, args.reuniao_id, options.expectedVersion);
      requireScheduled(view.meeting);
      // ActionService fornece a transação do lote a toda operação WRITE; tudo abaixo usa só ela (D5).
      await meetings.statusInTx(tx as CrmTx, neroMeetingContext(ctx, options.idempotencyKey), view.meeting.id,
        meetingStatusSchema.parse({ expectedVersion: view.meeting.version, status: 'CANCELED', cancellationReason: args.motivo }));
      return {
        entityId: view.meeting.id, label: `Reunião com ${view.lead} desmarcada`, version, versionKey: view.meeting.id,
        summary: `Desmarcar reunião com ${view.lead} de ${formatWindow(view.meeting.startsAt, view.meeting.endsAt, ctx.timezone)} (responsável: ${view.responsible})${args.motivo ? ` — motivo: ${truncate(args.motivo, 200)}` : ''}`,
        logs: [{ event: 'nero_crm_meeting_canceled', companyId: ctx.companyId, userId: ctx.userId, meetingId: view.meeting.id }],
      };
    },
  };
}

const OUTCOME = { REALIZADA: 'COMPLETED', NAO_COMPARECEU: 'NO_SHOW' } as const;
const outcomeText = optionalField(z.string().trim().min(1).max(10000));
const outcomeArgs = z.object({ reuniao_id: z.uuid(), resultado: z.enum(['REALIZADA', 'NAO_COMPARECEU']), notas: outcomeText, proximos_passos: outcomeText }).strict()
  .refine((args) => args.resultado === 'REALIZADA' || (args.notas === undefined && args.proximos_passos === undefined),
    { message: 'Notas e próximos passos só valem para reunião realizada.', path: ['notas'] });
type OutcomeArgs = z.output<typeof outcomeArgs>;

/** Registrar resultado pelo Nero (RN-10, D13): só reunião agendada cujo início já passou. */
export function meetingOutcomeOperation(meetings: MeetingsService): WriteOperation<OutcomeArgs> {
  return {
    kind: 'WRITE', name: 'registrar_resultado_reuniao', permission: 'agenda.manage', versionScope: 'meeting', requiresVersion: true,
    versionKey: (args) => args.reuniao_id,
    description: 'Registra o resultado de uma reunião agendada que já começou. dados: {"reuniao_id": id vindo de consultar_agenda, "resultado": "REALIZADA" ou "NAO_COMPARECEU", "notas": "texto opcional", "proximos_passos": "texto opcional"}. Notas e próximos passos só com REALIZADA.',
    schema: outcomeArgs,
    summarize: () => 'Registrar resultado de reunião',
    async execute(tx, ctx, args, options) {
      const { view, version } = await versionedMeeting(tx, ctx, args.reuniao_id, options.expectedVersion);
      requireScheduled(view.meeting);
      if (view.meeting.startsAt.getTime() > Date.now()) throw new BadRequestException(MEETING_MESSAGES.notStarted);
      // ActionService fornece a transação do lote a toda operação WRITE; tudo abaixo usa só ela (D5).
      await meetings.statusInTx(tx as CrmTx, neroMeetingContext(ctx, options.idempotencyKey), view.meeting.id, meetingStatusSchema.parse({
        expectedVersion: view.meeting.version, status: OUTCOME[args.resultado], outcomeNotes: args.notas, nextSteps: args.proximos_passos,
      }));
      const done = args.resultado === 'REALIZADA';
      const details = [args.notas ? `notas: ${truncate(args.notas, 200)}` : null, args.proximos_passos ? `próximos passos: ${truncate(args.proximos_passos, 200)}` : null].filter(Boolean);
      const outcome = done ? `como realizada${details.length ? ` (${details.join('; ')})` : ''}` : 'como não compareceu';
      return {
        entityId: view.meeting.id, label: `Reunião com ${view.lead} registrada ${done ? 'como realizada' : 'como não compareceu'}`, version, versionKey: view.meeting.id,
        summary: `Registrar reunião com ${view.lead} de ${formatDay(localParts(view.meeting.startsAt, ctx.timezone).date)} ${outcome}`,
        logs: [{ event: 'nero_crm_meeting_outcome', companyId: ctx.companyId, userId: ctx.userId, meetingId: view.meeting.id, status: OUTCOME[args.resultado] }],
      };
    },
  };
}
