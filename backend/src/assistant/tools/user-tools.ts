// backend/src/assistant/tools/user-tools.ts
import { z } from 'zod';
import type { RosterFilter, RosterItem, UsersService } from '../../users/users.service.js';
import { brDateIn } from '../nero-format.js';
import { optionalSearch, parseToolArgs } from './read-support.js';
import type { ReadTool } from './types.js';

const SITUATION_FILTER = { ATIVOS: 'ACTIVE', SEM_ACESSO: 'NO_ACCESS', CONVITES_PENDENTES: 'PENDING_INVITES', CONVITES_ENCERRADOS: 'CLOSED_INVITES', TODOS: 'ALL' } as const satisfies Record<string, RosterFilter['situation']>;
/** Mesmos rótulos da tela de usuários (frontend/src/features/users/UsersPage.tsx:17 e frontend/src/utils/format.ts:39). */
const SITUATION_LABELS: Record<RosterItem['situation'], string> = { OWNER: 'Titular da conta', ACTIVE: 'Ativo', INACTIVE: 'Sem acesso', PENDING: 'Convite pendente', EXPIRED: 'Expirado', REVOKED: 'Cancelado' };
const ROLE_LABELS: Record<RosterItem['roleLabel'], string> = { OWNER: 'Proprietário', MANAGER: 'Gerente', COLLABORATOR: 'Colaborador' };
/** send_status do último e-mail do convite. CANCELED (convite encerrado) e ausência não viram rótulo. */
const DELIVERY_LABELS: Record<string, string> = { QUEUED: 'Na fila', RETRYING: 'Na fila', SENDING: 'Na fila', ACCEPTED: 'Enviado', FAILED: 'Falhou', UNKNOWN: 'Falhou' };
const MAX_ITEMS = 10;

const argsSchema = z.object({ situacao: z.enum(['ATIVOS', 'SEM_ACESSO', 'CONVITES_PENDENTES', 'CONVITES_ENCERRADOS', 'TODOS']), busca: optionalSearch(100) }).strict();
const plural = (count: number, one: string, many: string) => `${count} ${count === 1 ? one : many}`;

export function createUsersTool(users: UsersService): ReadTool {
  return {
    kind: 'READ', name: 'consultar_usuarios', permission: 'ACCOUNT_OWNER',
    description: 'Lista os usuários e convites desta empresa, com situação, rótulo, empresas da conta com acesso e vagas do plano. O e-mail vem sempre mascarado e não há lista de permissões. Use antes de cancelar ou reenviar convite ou desativar usuário: o id vem daqui.',
    parameters: {
      type: 'object',
      properties: {
        situacao: { type: 'string', enum: Object.keys(SITUATION_FILTER), description: 'ATIVOS (inclui o titular), SEM_ACESSO, CONVITES_PENDENTES, CONVITES_ENCERRADOS (expirados e cancelados) ou TODOS.' },
        busca: { type: ['string', 'null'], description: 'Parte do nome ou do e-mail; null lista todos.' },
      },
      required: ['situacao', 'busca'], additionalProperties: false,
    },
    async run(ctx, raw) {
      const args = parseToolArgs(argsSchema, raw);
      const roster = await users.companyRoster(ctx.actor.accountId, ctx.userId, ctx.companyId, { situation: SITUATION_FILTER[args.situacao], search: args.busca, limit: MAX_ITEMS });
      const itens = roster.items.map((item) => ({
        id: item.id, tipo: item.kind === 'MEMBER' ? 'MEMBRO' : 'CONVITE', nome: item.name, email: item.maskedEmail,
        situacao: SITUATION_LABELS[item.situation], rotulo: ROLE_LABELS[item.roleLabel], empresas: item.companies,
        ...(item.kind === 'INVITATION' && item.expiresAt ? { validade: brDateIn(item.expiresAt, ctx.timezone, true) } : {}),
        ...(item.deliveryStatus && DELIVERY_LABELS[item.deliveryStatus] ? { email_convite: DELIVERY_LABELS[item.deliveryStatus] } : {}),
      }));
      const { capacity, totals } = roster;
      return {
        output: {
          empresa: roster.companyName,
          vagas: { limite: capacity.limit, ocupadas: capacity.occupied, reservadas: capacity.reserved, livres: capacity.available },
          totais: { ativos: totals.active, semAcesso: totals.noAccess, convitesPendentes: totals.pendingInvites, convitesEncerrados: totals.closedInvites },
          itens, mais: roster.matched - itens.length,
        },
        // Só contagens: nomes e e-mails de terceiros não entram no histórico da conversa (Spec C1 §6.2).
        memory: `Usuários de ${roster.companyName}: ${plural(totals.active, 'ativo', 'ativos')}, ${plural(totals.pendingInvites, 'convite pendente', 'convites pendentes')}, ${plural(capacity.available, 'vaga livre', 'vagas livres')}.`,
      };
    },
  };
}
