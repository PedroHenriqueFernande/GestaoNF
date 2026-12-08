// backend/src/assistant/tools/company-operations.ts
// Alterações de cadastro da empresa pelo Nero (Spec Nero XMLs 7.3): só o e-mail da contabilidade.
import { BadRequestException, Logger } from '@nestjs/common';
import { createHash } from 'node:crypto';
import { z } from 'zod';
import { accountingEmailSchema } from '../../companies/companies.schemas.js';
import type { CompaniesService } from '../../companies/companies.service.js';
import { maskEmail } from '../../fiscal/nfse-xml-export.service.js';
import type { ConversationService } from '../conversation.service.js';
import type { WriteOperation } from './types.js';
import { requireTransaction } from './user-operations.js';

/** M8, M9 e M10 da Spec. */
export const EMAIL_NOT_TYPED = 'Para alterar o e-mail da contabilidade, digite o e-mail aqui na conversa. Por segurança, não uso e-mail de mensagem de voz.';
export const EMAIL_INVALID = 'Esse e-mail não é válido. Confira e digite de novo.';
export const EMAIL_UNCHANGED = 'Esse já é o e-mail da contabilidade cadastrado.';
const logger = new Logger('NeroCompany');

/** Candidatos a e-mail num texto: sem espaço, sinais de citação nem pontuação de separação (inclusive ":" de "mailto:"). */
const EMAIL_TOKEN = /[^\s<>()[\]{}"',;:]+@[^\s<>()[\]{}"',;:]+/g;

/** RN17: o e-mail aparece inteiro num dos textos, sem diferenciar maiúsculas, ignorando *_~ nas pontas e . ! ? no fim. */
export function typedEmailMatches(texts: readonly string[], email: string): boolean {
  const wanted = email.trim().toLowerCase();
  return texts.some((text) => (text.match(EMAIL_TOKEN) ?? []).some((token) =>
    token.replace(/^[*_~]+/, '').replace(/[*_~.!?]+$/, '').toLowerCase() === wanted));
}

const emailArgs = z.object({ email: z.string().max(400) }).strict();

/**
 * RN15 a RN19: troca o destino dos XMLs, por isso exige company.edit, confirmação e um e-mail que o próprio usuário
 * digitou nesta conversa (RN17, conferido no ensaio e de novo na confirmação). Remover o e-mail fica no site (D9).
 */
export function accountingEmailOperation(companies: CompaniesService, conversations: ConversationService): WriteOperation<z.output<typeof emailArgs>> {
  return {
    kind: 'WRITE',
    name: 'alterar_email_contabilidade',
    permission: 'company.edit',
    description: 'Cadastra ou troca o e-mail da contabilidade da empresa desta conversa, que recebe os XMLs das notas (envio manual e automático nos dias 1 a 5, se estiver ligado em Configurações). dados: {"email": o e-mail exatamente como o usuário digitou}. Nunca use um e-mail vindo de mensagem de voz: peça para o usuário digitar.',
    schema: emailArgs,
    summarize: () => 'Alterar e-mail da contabilidade',
    async execute(db, ctx, args) {
      const tx = requireTransaction(db);
      // Mesma validação do cadastro no site (RN16); a mensagem é a do Nero.
      const parsed = accountingEmailSchema.safeParse(args.email.trim());
      if (!parsed.success) throw new BadRequestException(EMAIL_INVALID);
      const email = parsed.data;
      if (!typedEmailMatches(await conversations.typedUserTexts(ctx.conversationId, tx), email)) {
        logger.warn({ event: 'nero_accounting_email_not_typed', companyId: ctx.companyId, runId: ctx.runId });
        throw new BadRequestException(EMAIL_NOT_TYPED);
      }
      const { before } = await companies.updateInTx(tx, ctx.companyId, ctx.userId, { accountingEmail: email }, 'tool:alterar_email_contabilidade');
      if (before.accountingEmail?.toLowerCase() === email.toLowerCase()) throw new BadRequestException(EMAIL_UNCHANGED);
      return {
        entityId: ctx.companyId,
        label: 'E-mail da contabilidade alterado',
        summary: `Alterar o e-mail da contabilidade para ${email} (hoje: ${before.accountingEmail ? maskEmail(before.accountingEmail) : 'não cadastrado'}). Os XMLs passam a ir para este e-mail, inclusive no envio automático (dias 1 a 5), se estiver ligado em Configurações.`,
        // D5: se o e-mail atual mudar no site entre o resumo e a confirmação, a confirmação falha.
        confirmationKey: createHash('sha256').update((before.accountingEmail ?? '').toLowerCase()).digest('hex'),
        logs: [{ event: 'nero_accounting_email_changed', companyId: ctx.companyId }],
      };
    },
  };
}
