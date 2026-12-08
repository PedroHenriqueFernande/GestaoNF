// backend/src/assistant/tools/form-tools.ts
import { Logger } from '@nestjs/common';
import { z } from 'zod';
import { publicFormLink } from '../../common/web-origin.js';
import { formListSchema } from '../../crm/form.schemas.js';
import type { FormsService } from '../../crm/forms.service.js';
import type { LeadsService } from '../../crm/leads.service.js';
import { brDate } from '../nero-format.js';
import { localParts } from './local-time.js';
import { localDay } from './proposal-read-tools.js';
import { optionalSearch, parseToolArgs, truncate } from './read-support.js';
import type { ReadTool } from './types.js';

const logger = new Logger('NeroForms');
const listArgs = z.object({ busca: optionalSearch(200), situacao: z.enum(['ATIVOS', 'TODOS']) }).strict();
const entryArgs = z.object({ formulario_id: z.uuid().nullable(), entrada_id: z.uuid().nullable() }).strict();

/** Resposta legível (D14): opção vira o rótulo; múltipla escolha, rótulos separados por vírgula; texto até 500 caracteres. */
export function answerText(value: unknown): string {
  if (value === null || value === undefined || value === '' || (Array.isArray(value) && !value.length)) return '(sem resposta)';
  if (Array.isArray(value)) return value.map(answerText).join(', ');
  if (typeof value === 'object' && 'label' in value && typeof value.label === 'string') return value.label;
  return truncate(String(value), 500);
}

export function createFormListTool(forms: FormsService): ReadTool {
  return {
    kind: 'READ', name: 'listar_formularios', permission: 'forms.access',
    description: 'Lista os formulários de captação da empresa atual, com o link público (só dos ativos), o número de entradas e a data da última. Use quando o usuário pedir o link de um formulário.',
    parameters: {
      type: 'object',
      properties: {
        busca: { type: ['string', 'null'], description: 'Nome do formulário citado pelo usuário; null lista todos.' },
        situacao: { type: 'string', enum: ['ATIVOS', 'TODOS'], description: 'ATIVOS para mandar link; TODOS se o usuário pedir os inativos.' },
      },
      required: ['busca', 'situacao'], additionalProperties: false,
    },
    async run(ctx, raw) {
      const args = parseToolArgs(listArgs, raw);
      const result = await forms.list({ companyId: ctx.companyId, userId: ctx.userId },
        formListSchema.parse({ search: args.busca ?? undefined, status: args.situacao === 'ATIVOS' ? 'ACTIVE' : 'ALL', limit: 20, offset: 0 }));
      let unavailable = false;
      const formularios = result.items.map((form) => {
        const active = form.status === 'ACTIVE';
        const link = active ? publicFormLink(form.slug) : null;
        if (active && !link) unavailable = true;
        return { id: form.id, nome: form.name, situacao: active ? 'ativo' : 'inativo', link, entradas: form.entryCount, ultima_entrada: localDay(form.lastEntryAt, ctx.timezone) };
      });
      // WEB_ORIGIN inválido não é erro para o usuário (Spec seção 13): link nulo, aviso e log sem dados.
      if (unavailable) logger.warn({ event: 'nero_form_link_unavailable', companyId: ctx.companyId, runId: ctx.runId });
      return {
        output: { total: result.total, formularios, ...(unavailable ? { aviso: 'link indisponível no momento' } : {}) },
        memory: `Lista de formulários: ${result.total}.`,
      };
    },
  };
}

type EntrySummary = { id: string; leadId: string; formName: string; receivedAt: Date; name: string; phone: string | null; email: string | null };
function entrySummary(entry: EntrySummary, timezone: string) {
  const at = localParts(entry.receivedAt, timezone);
  return { id: entry.id, lead_id: entry.leadId, formulario: entry.formName, recebida_em: `${brDate(at.date)} ${at.time}`, nome: entry.name, telefone: entry.phone, email: entry.email };
}

export function createFormEntriesTool(leads: LeadsService): ReadTool {
  return {
    kind: 'READ', name: 'entradas_formulario', permission: 'crm.access',
    description: 'Entradas recebidas pelos formulários: sem entrada_id, as 10 mais recentes (de um formulário, ou de todos com formulario_id null), resumidas; com entrada_id, a resposta completa dessa entrada. Só traga a resposta completa quando o usuário pedir.',
    parameters: {
      type: 'object',
      properties: {
        formulario_id: { type: ['string', 'null'], description: 'id vindo de listar_formularios, ou null para todos.' },
        entrada_id: { type: ['string', 'null'], description: 'id de uma entrada já listada, para ver a resposta completa; senão null.' },
      },
      required: ['formulario_id', 'entrada_id'], additionalProperties: false,
    },
    async run(ctx, raw) {
      const args = parseToolArgs(entryArgs, raw);
      const crm = { companyId: ctx.companyId, userId: ctx.userId };
      if (args.entrada_id) {
        const entry = await leads.formEntryResponse(crm, args.entrada_id);
        const respostas = entry.answers.map((answer) => ({ pergunta: answer.label, resposta: answerText(answer.value) }));
        return { output: { entrada: { ...entrySummary(entry, ctx.timezone), respostas } }, memory: 'Resposta de formulário consultada.' };
      }
      const result = await leads.formEntries(crm, { formId: args.formulario_id, limit: 10 });
      return {
        output: { total: result.total, entradas: result.items.map((entry) => entrySummary(entry, ctx.timezone)) },
        memory: `Entradas de formulário: ${result.total}.`,
      };
    },
  };
}
