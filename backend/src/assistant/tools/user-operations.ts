// backend/src/assistant/tools/user-operations.ts
import { ConflictException, GoneException, HttpException, NotFoundException } from '@nestjs/common';
import { z } from 'zod';
import { isPermissionDenial } from '../../permissions/actor.js';
import type { MemberRemovalResult, UserCommandOrigin, UsersService } from '../../users/users.service.js';
import type { DbExecutor, Tx } from '../db-types.js';
import type { ExecutionContext } from '../execution-context.js';
import { ONLY_ON_WEB_GUIDANCE } from '../prompt.js';
import type { WriteOperation } from './types.js';
import { VERSION_CONFLICT_MESSAGE } from './write-support.js';

const isTransaction = (db: DbExecutor): db is Tx => 'rollback' in db;

/**
 * As operações de usuários gravam o e-mail do convite na mesma transação (outbox), por isso exigem Tx.
 * O ActionService sempre passa a transação, no ensaio e na confirmação; receber o banco solto é defeito de programação.
 */
export function requireTransaction(db: DbExecutor): Tx {
  if (!isTransaction(db)) throw new Error('Operação de usuários exige transação');
  return db;
}

// ---- Tradutor único de erros (Spec C1 D10, §11) ----

type ErrorTarget = 'revoke' | 'resend' | 'member';
export const INVITATION_NOT_PENDING_MESSAGE = `Esse convite não está mais pendente. Para convidar de novo: ${ONLY_ON_WEB_GUIDANCE}, em Usuários.`;
const NOT_FOUND: Record<ErrorTarget, string> = {
  revoke: 'Não encontrei esse convite nesta empresa.', resend: 'Não encontrei esse convite nesta empresa.', member: 'Não encontrei esse usuário com acesso a esta empresa.',
};
const BY_CODE: Record<string, string> = {
  OWNER_PROTECTED: 'O titular da conta não pode ser desativado.',
  VERSION_CONFLICT: VERSION_CONFLICT_MESSAGE,
  INVITATION_ALREADY_ACCEPTED: 'Esse convite já foi aceito. Para tirar o acesso, peça para desativar o usuário.',
  INVITATION_RESEND_LIMIT: 'Esse convite foi enviado há menos de 1 minuto ou já foi reenviado 5 vezes hoje. Tente mais tarde.',
  COMPANY_UNAVAILABLE: 'Não consegui tirar só esta empresa porque o usuário tem acesso a uma empresa indisponível. Faça pelo GestãoNF, em Usuários.',
};

const PASSTHROUGH_CODES = new Set(['EMAIL_RECIPIENT_NOT_ALLOWED', 'EMAIL_SENDER_NOT_MEMBER']);

/**
 * Exceções do UsersService e do outbox de e-mail viram 404/409 com texto em português: nunca 429/5xx (que o tradutor
 * geral trataria como RETRYABLE) nem código técnico. Negação de permissão, falhas que não são HTTP e as recusas EMAIL_RECIPIENT_NOT_ALLOWED e EMAIL_SENDER_NOT_MEMBER passam como vieram.
 */
export function userCommandError(error: unknown, target: ErrorTarget): unknown {
  if (isPermissionDenial(error) || !(error instanceof HttpException)) return error;
  const status = error.getStatus();
  const response = error.getResponse();
  const body = typeof response === 'object' && response !== null ? response as { code?: unknown; companies?: unknown } : {};
  const code = typeof body.code === 'string' ? body.code : null;
  if (code === 'COMPANY_USER_LIMIT_REACHED') {
    const names = Array.isArray(body.companies) ? body.companies.map((company: { tradeName?: unknown }) => String(company.tradeName)) : [];
    return new ConflictException(`Não há vaga livre em ${companyList(names)} para reenviar esse convite.`);
  }
  if (code && BY_CODE[code]) return new ConflictException(BY_CODE[code]);
  if (error instanceof NotFoundException) return new NotFoundException(NOT_FOUND[target]);
  if (error instanceof GoneException) return new ConflictException(INVITATION_NOT_PENDING_MESSAGE);
  if (target === 'resend') {
    // Só o reenvio grava e-mail. As recusas da base de e-mail têm código estável (EmailsService): 429 = limite diário da empresa;
    // 5xx = envio desativado, WEB_ORIGIN ou chave de proteção; EMAIL_RECIPIENT_SUPPRESSED = destinatário bloqueado.
    // EMAIL_KEY_REUSED não ocorre aqui: a chave do e-mail leva a versão nova do convite.
    if (status === 429) return new ConflictException('O limite diário de e-mails desta empresa foi atingido. Tente amanhã.');
    if (status >= 500) return new ConflictException('O envio de e-mails está indisponível agora. Tente mais tarde.');
    if (code === 'EMAIL_RECIPIENT_SUPPRESSED') return new ConflictException('O e-mail do convidado recusou mensagens anteriores. Corrija o convite no GestãoNF, em Usuários.');
  }
  // Recusas da base de e-mail que passam como vieram (modo de teste do Resend e autor sem vínculo com a empresa).
  if (code && PASSTHROUGH_CODES.has(code)) return error;
  if (code) return new ConflictException('Não consegui concluir essa alteração. Peça uma nova proposta para conferir.');
  return error;
}

// ---- Resumo (Spec C1 §9) ----

/** Até 5 nomes; depois, "e mais N". */
export function companyList(names: string[]) {
  return names.length <= 5 ? names.join(', ') : `${names.slice(0, 5).join(', ')} e mais ${names.length - 5}`;
}
const plural = (count: number, one: string, many: string) => `${count} ${count === 1 ? one : many}`;

export function memberRemovalSummary(companyName: string, scope: 'ESTA_EMPRESA' | 'TODAS_AS_EMPRESAS', result: MemberRemovalResult) {
  const who = `${result.name} (${result.maskedEmail})`;
  const nero = result.neroAccessRevoked > 0 ? ', inclusive pelo Nero' : '';
  const invitations = result.revokedInvitations > 0 ? ' O convite pendente para o mesmo e-mail também é cancelado.' : '';
  if (scope === 'TODAS_AS_EMPRESAS') {
    return `Desativar ${who} em todas as empresas da conta: perde o acesso a ${plural(result.removedCompanies.length, 'empresa', 'empresas')} (${companyList(result.removedCompanies)})${nero}.${invitations}`;
  }
  if (!result.remainingCompanies.length) return `Desativar ${who}: a ${companyName} era a única empresa dele na conta, então perde todo o acesso${nero}.${invitations}`;
  return `Tirar ${who} da ${companyName}: perde o acesso a esta empresa${nero}. Continua com acesso a ${plural(result.remainingCompanies.length, 'outra empresa', 'outras empresas')} da conta (${companyList(result.remainingCompanies)}), com as mesmas permissões, porque as permissões valem para a conta inteira.${invitations}`;
}

// ---- Operações ----

const invitationArgs = z.object({ id: z.uuid() }).strict();
const memberArgs = z.object({ id: z.uuid(), escopo: z.enum(['ESTA_EMPRESA', 'TODAS_AS_EMPRESAS']) }).strict();
const origin = (ctx: ExecutionContext): UserCommandOrigin => ({ source: 'NERO', companyId: ctx.companyId });
/** Ensaio: sem versão. Confirmação: a versão lida no ensaio; outra operação do lote sobre o mesmo convite não confere de novo (versionScope). */
const invitationVersion = (expected: string | undefined) => (expected === undefined ? null : Number(expected));

export function revokeInvitationOperation(users: UsersService): WriteOperation<z.output<typeof invitationArgs>> {
  return {
    kind: 'WRITE', accountScope: true, name: 'cancelar_convite', permission: 'ACCOUNT_OWNER', versionScope: 'user-invitation', requiresVersion: true,
    description: 'Cancela um convite pendente desta empresa: o link deixa de valer e a vaga reservada é liberada. dados: {"id": id do convite vindo de consultar_usuarios}.',
    schema: invitationArgs,
    summarize: () => 'Cancelar convite',
    async execute(db, ctx, args, options) {
      try {
        const result = await users.revokeInvitationInTx(requireTransaction(db), { accountId: ctx.actor.accountId, actorUserId: ctx.userId, companyId: ctx.companyId,
          invitationId: args.id, expectedVersion: invitationVersion(options.expectedVersion), requestKey: options.idempotencyKey, origin: origin(ctx) });
        return { entityId: result.invitationId, version: String(result.versionBefore), label: `Convite de ${result.name} cancelado`,
          summary: `Cancelar o convite de ${result.name} (${result.maskedEmail}) para ${companyList(result.companies)}: o link deixa de valer e a vaga reservada é liberada.`,
          logs: [{ event: 'nero_invitation_revoked', accountId: ctx.actor.accountId, companyId: ctx.companyId, invitationId: result.invitationId }] };
      } catch (error) {
        throw userCommandError(error, 'revoke');
      }
    },
  };
}

export function resendInvitationOperation(users: UsersService): WriteOperation<z.output<typeof invitationArgs>> {
  return {
    kind: 'WRITE', accountScope: true, name: 'reenviar_convite', permission: 'ACCOUNT_OWNER', versionScope: 'user-invitation', requiresVersion: true,
    description: 'Reenvia um convite pendente desta empresa: novo link válido por 24 horas, o anterior deixa de valer, e o e-mail sai depois da confirmação. dados: {"id": id do convite vindo de consultar_usuarios}.',
    schema: invitationArgs,
    summarize: () => 'Reenviar convite',
    async execute(db, ctx, args, options) {
      try {
        const result = await users.resendInvitationInTx(requireTransaction(db), { accountId: ctx.actor.accountId, actorUserId: ctx.userId, companyId: ctx.companyId,
          invitationId: args.id, expectedVersion: invitationVersion(options.expectedVersion), requestKey: options.idempotencyKey, origin: origin(ctx) });
        return { entityId: result.invitationId, version: String(result.versionBefore), label: `Convite de ${result.name} reenviado`,
          summary: `Reenviar o convite de ${result.name} (${result.maskedEmail}) para ${companyList(result.companies)}: novo link válido por 24 horas, e o link anterior deixa de valer. O e-mail sai depois da confirmação.`,
          logs: [{ event: 'nero_invitation_resent', accountId: ctx.actor.accountId, companyId: ctx.companyId, invitationId: result.invitationId }] };
      } catch (error) {
        throw userCommandError(error, 'resend');
      }
    },
  };
}

export function removeMemberOperation(users: UsersService): WriteOperation<z.output<typeof memberArgs>> {
  return {
    kind: 'WRITE', accountScope: true, name: 'desativar_usuario', permission: 'ACCOUNT_OWNER', versionScope: 'user-member', requiresVersion: true,
    description: 'Tira o acesso de um usuário. dados: {"id": id do usuário vindo de consultar_usuarios, "escopo": "ESTA_EMPRESA" (só desta empresa) ou "TODAS_AS_EMPRESAS" (todas as empresas da conta)}. Se o usuário não disser o alcance, pergunte antes. Nunca use para o titular da conta.',
    schema: memberArgs,
    summarize: () => 'Desativar usuário',
    async execute(db, ctx, args, options) {
      try {
        const result = await users.removeMemberInTx(requireTransaction(db), { accountId: ctx.actor.accountId, actorUserId: ctx.userId, companyId: ctx.companyId,
          userId: args.id, scope: args.escopo === 'ESTA_EMPRESA' ? 'COMPANY' : 'ACCOUNT', expectedVersion: options.expectedVersion ?? null,
          requestKey: options.idempotencyKey, origin: origin(ctx) });
        return { entityId: result.userId, version: result.versionBefore, label: `Acesso de ${result.name} removido`,
          summary: memberRemovalSummary(ctx.companyName, args.escopo, result),
          logs: [{ event: 'nero_member_removed', accountId: ctx.actor.accountId, companyId: ctx.companyId, targetUserId: result.userId, scope: args.escopo }] };
      } catch (error) {
        throw userCommandError(error, 'member');
      }
    },
  };
}
