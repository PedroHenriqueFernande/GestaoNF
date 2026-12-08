// backend/src/assistant/tools/lead-operations.ts
import { services } from '@gestaonf/database/schema';
import { and, eq } from 'drizzle-orm';
import { z } from 'zod';
import type { CrmTx } from '../../crm/crm-normalization.js';
import { candidatesSchema, createLeadSchema } from '../../crm/crm.schemas.js';
import type { LeadCaptureService } from '../../crm/lead-capture.service.js';
import type { LeadsService } from '../../crm/leads.service.js';
import { truncate } from './read-support.js';
import type { WriteOperation } from './types.js';
import { optionalField } from './write-support.js';

export const LEAD_CONTACT_REQUIRED = 'Para cadastrar o lead preciso do telefone ou do e-mail.';

const leadArgs = z.object({
  nome: z.string().trim().min(1).max(200),
  telefone: optionalField(z.string().trim().min(1).max(64)),
  email: optionalField(z.string().trim().toLowerCase().pipe(z.email().max(254))),
  servico_id: optionalField(z.uuid()),
  observacao: optionalField(z.string().trim().min(1).max(10000)),
}).strict().refine((args) => !!(args.telefone || args.email), { message: LEAD_CONTACT_REQUIRED, path: ['telefone'] });
type LeadArgs = z.output<typeof leadArgs>;

const candidateNames = (names: string[]) => names.length <= 3 ? names.join(', ') : `${names.slice(0, 3).join(', ')} e mais ${names.length - 3}`;

/** Lead novo pelo Nero (RN-01 a RN-03, D10, D14): mesma captação do site, com origem NERO e candidatos no resumo. */
export function createLeadOperation(leads: LeadsService, capture: LeadCaptureService): WriteOperation<LeadArgs> {
  return {
    kind: 'WRITE', name: 'criar_lead', permission: 'crm.create', versionScope: 'lead',
    description: 'Cadastra um lead no CRM (cria também a negociação no funil padrão). dados: {"nome": "...", "telefone": "...", "email": "...", "servico_id": id vindo de buscar_servicos, "observacao": "..."}. Exige telefone ou e-mail. Antes, use buscar_leads para não duplicar. Para marcar reunião com o lead novo na mesma proposta, use em criar_reuniao "lead": {"$ref": índice desta operação}.',
    schema: leadArgs,
    summarize: (args) => `Novo lead: ${String(args.nome ?? '')}`,
    async execute(tx, ctx, args, options) {
      const crm = { companyId: ctx.companyId, userId: ctx.userId };
      // Candidatos lidos no tx do lote (D5), só entre contatos anteriores a ele: nem o lead criado agora nem os de operações anteriores do lote entram.
      const typedTx = tx as CrmTx;
      const { items: candidates } = await leads.candidatesInTx(typedTx, crm, candidatesSchema.parse({ phone: args.telefone, email: args.email }));
      const input = createLeadSchema.parse({
        lead: { name: args.nome, phone: args.telefone, email: args.email, notes: args.observacao },
        interest: { primaryServiceId: args.servico_id ?? null },
      });
      // ActionService fornece a transação do lote a toda operação WRITE.
      const created = await capture.captureInTx(crm, input, options.idempotencyKey, typedTx, undefined,
        { kind: 'NERO', namespace: 'nero:action', eventId: options.idempotencyKey });
      const [service] = args.servico_id ? await tx.select({ name: services.name }).from(services)
        .where(and(eq(services.companyId, ctx.companyId), eq(services.id, args.servico_id))).limit(1) : [];
      const details = [
        args.telefone ? `tel. ${args.telefone}` : null, args.email ? `e-mail ${args.email}` : null,
        service ? `interesse: ${service.name}` : null, args.observacao ? `obs.: ${truncate(args.observacao, 200)}` : null,
      ].filter(Boolean).join('; ');
      const warning = candidates.length ? ` · ⚠️ Já existe lead com este telefone ou e-mail: ${candidateNames(candidates.map((item) => item.name))}` : '';
      return {
        entityId: created.leadId, label: `Lead ${args.nome}`,
        summary: `Novo lead: ${args.nome} (${[details, 'origem: Nero'].filter(Boolean).join('; ')})${warning}`,
        confirmationKey: candidates.length ? `candidatos:${candidates.map((item) => item.id).sort().join(',')}` : undefined,
        logs: [{ event: 'nero_crm_lead_created', companyId: ctx.companyId, leadId: created.leadId, userId: ctx.userId }],
      };
    },
  };
}
