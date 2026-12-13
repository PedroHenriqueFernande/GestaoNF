import { companyOperational, companyReadable } from '../accounts/account-policy.js';
import { BadRequestException, ConflictException, Inject, Injectable, NotFoundException, ServiceUnavailableException } from '@nestjs/common';
import { createHash, randomBytes } from 'node:crypto';
import { assistantActions, companies, companyUsers, neroConversations, users, whatsappConnections, whatsappConsentEvents, whatsappIdentityAliases, whatsappLinkChallenges, whatsappLinkCompanies, whatsappLinks, whatsappOutboundMessages, whatsappRequests, whatsappSessions } from '@gestaonf/database/schema';
import { and, asc, desc, eq, gt, gte, inArray, isNull, ne, or, sql } from 'drizzle-orm';
import { DatabaseService } from '../database/database.module.js';
import { WhatsAppConnectionService } from './whatsapp-connection.service.js';
import { can } from '../permissions/actor.js';
import { hasOperationalCompany, resolveCompanyList, runAsMember } from '../permissions/permission-resolver.js';

const hashToken = (token: string) => createHash('sha256').update(token).digest('hex');
type Tx = Parameters<Parameters<DatabaseService['db']['transaction']>[0]>[0];
/** Chave de serialização por alias, igual na confirmação e na resolução de identidade. */
export const aliasLockKey = (connectionId: string, chatId: string) => `${connectionId}:alias:${chatId}`;
export type LinkChallengeInput = { mode?: 'NEW_NUMBER' | 'EXISTING_NUMBER'; linkId?: string };
export function connectionToken(text: string) {
  return text.trim().match(/^Quero\s+vincular\s+minha\s+empresa\s+.+?\s+ao\s+meu\s+secret[aá]rio\s+virtual,\s*meu\s+c[oó]digo\s+[eé]\s+([A-Za-z0-9_-]{16,})\.?$/i)?.[1]
    ?? text.trim().match(/^VINCULAR\s+(?:NERO|NILO)\s+([A-Za-z0-9_-]{16,})$/i)?.[1];
}

@Injectable()
export class WhatsAppLinkService {
  constructor(
    @Inject(DatabaseService) private readonly database: DatabaseService,
    @Inject(WhatsAppConnectionService) private readonly connections: WhatsAppConnectionService,
  ) {}

  /** Empresas vinculadas a este número com vínculo e acesso ativos, antes da permissão do Nero. */
  private linkedCompanies(linkId: string, userId: string) {
    return this.database.db.select({ companyLinkId: whatsappLinkCompanies.id, companyId: companies.id, tradeName: companies.tradeName, taxId: companies.taxId })
      .from(whatsappLinkCompanies).innerJoin(whatsappLinks, eq(whatsappLinks.id, whatsappLinkCompanies.linkId))
      .innerJoin(companies, eq(companies.id, whatsappLinkCompanies.companyId))
      .innerJoin(companyUsers, and(eq(companyUsers.companyId, companies.id), eq(companyUsers.userId, whatsappLinkCompanies.userId)))
      .innerJoin(users, eq(users.id, companyUsers.userId))
      .where(and(eq(whatsappLinkCompanies.linkId, linkId), eq(whatsappLinkCompanies.userId, userId), eq(whatsappLinkCompanies.status, 'ACTIVE'), eq(whatsappLinks.status, 'ACTIVE'), eq(companies.status, 'ACTIVE'), companyReadable(companies.id), eq(companyUsers.status, 'ACTIVE'), eq(users.status, 'ACTIVE')))
      .orderBy(asc(companies.tradeName), asc(companies.id));
  }

  /**
   * R25 (Spec RLS 01): vínculos pelo resolvedor; a leitura das empresas vinculadas ao número roda com essas empresas no contexto.
   * O resultado é o mesmo de antes: linkedCompanies já exigia vínculo ativo, empresa ativa e disponível.
   */
  private async linkedInContext(linkId: string, userId: string) {
    // Spec Planos 11.2 (E19): o usuário travado ainda tem as empresas vinculadas (todas LOCKED); só as não travadas contam como membros do Nero.
    const list = await resolveCompanyList(this.database.db, userId);
    const linked = list.length ? await runAsMember(userId, list.map((entry) => entry.membership), () => this.linkedCompanies(linkId, userId)) : [];
    const memberships = list.filter((entry) => entry.access !== 'LOCKED').map((entry) => entry.membership);
    return { memberships, linked };
  }

  /** Único ponto de elegibilidade do Nero: vínculo ativo e `nero.use` na empresa (Spec 9). */
  async eligibleCompanies(linkId: string, userId: string) {
    const { memberships, linked } = await this.linkedInContext(linkId, userId);
    const allowed = new Set(memberships.filter((membership) => can(membership.actor, 'nero.use')).map((membership) => membership.actor.companyId));
    return linked.filter((item) => allowed.has(item.companyId));
  }

  /** Distingue "sem empresa vinculada" de "sem permissão do Nero" na resposta. */
  async hasLinkedCompanies(linkId: string, userId: string) {
    return (await this.linkedInContext(linkId, userId)).linked.length > 0;
  }

  /**
   * RN-25: usuário travado (tem empresa vinculada a este número, mas nenhuma empresa operacional). Devolve a quem a resposta fixa se dirige:
   * titular ou colaborador. `null` quando não está travado. Não depende da permissão do Nero.
   */
  async lockedAudience(linkId: string, userId: string): Promise<'OWNER' | 'COLLABORATOR' | null> {
    if (!(await this.hasLinkedCompanies(linkId, userId))) return null;
    if (await hasOperationalCompany(this.database.db, userId)) return null;
    const list = await resolveCompanyList(this.database.db, userId);
    return list.some((item) => item.membership.actor.accountOwner) ? 'OWNER' : 'COLLABORATOR';
  }

  async status(userId: string, companyId: string) {
    const connection = await this.connections.active();
    if (!connection) return { configured: false, linked: false, connection: null, link: null, verifiedNumbers: [] };
    const verifiedNumbers = await this.database.db.select({ id: whatsappLinks.id, phoneE164: whatsappLinks.phoneE164, verifiedAt: whatsappLinks.verifiedAt })
      .from(whatsappLinks).where(and(eq(whatsappLinks.connectionId, connection.id), eq(whatsappLinks.userId, userId), eq(whatsappLinks.status, 'ACTIVE'))).orderBy(desc(whatsappLinks.verifiedAt));
    const [association] = await this.database.db.select({ id: whatsappLinkCompanies.id, linkId: whatsappLinks.id, companyId: whatsappLinkCompanies.companyId, phoneE164: whatsappLinks.phoneE164, verifiedAt: whatsappLinkCompanies.verifiedAt })
      .from(whatsappLinkCompanies).innerJoin(whatsappLinks, eq(whatsappLinks.id, whatsappLinkCompanies.linkId))
      .where(and(eq(whatsappLinkCompanies.connectionId, connection.id), eq(whatsappLinkCompanies.userId, userId), eq(whatsappLinkCompanies.companyId, companyId), eq(whatsappLinkCompanies.status, 'ACTIVE'), eq(whatsappLinks.status, 'ACTIVE'))).limit(1);
    return { configured: true, linked: Boolean(association), connection: { displayPhoneNumber: connection.displayPhoneNumber, environment: connection.environment }, link: association ?? null, verifiedNumbers };
  }

  /** Respostas do Nero que a Meta não entregou nesta empresa (últimos 7 dias). O motivo técnico fica só no banco. */
  async undelivered(userId: string, companyId: string) {
    const connection = await this.connections.active();
    if (!connection) return [];
    return this.database.db.select({ id: whatsappOutboundMessages.id, body: whatsappOutboundMessages.body, createdAt: whatsappOutboundMessages.createdAt, failedAt: whatsappOutboundMessages.failedAt })
      .from(whatsappOutboundMessages).innerJoin(whatsappLinks, eq(whatsappLinks.id, whatsappOutboundMessages.linkId))
      .where(and(eq(whatsappOutboundMessages.connectionId, connection.id), eq(whatsappLinks.userId, userId), or(eq(whatsappOutboundMessages.companyId, companyId), isNull(whatsappOutboundMessages.companyId)), eq(whatsappOutboundMessages.status, 'FAILED'), gte(whatsappOutboundMessages.createdAt, new Date(Date.now() - 7 * 86_400_000))))
      .orderBy(desc(whatsappOutboundMessages.createdAt)).limit(20);
  }

  async createChallenge(userId: string, companyId: string, input: LinkChallengeInput = {}) {
    const connection = await this.connections.active();
    if (!connection) throw new ServiceUnavailableException('O canal do WhatsApp do Nero não está disponível no momento');
    const mode = input.mode ?? 'NEW_NUMBER';
    return this.database.db.transaction(async (tx) => {
      await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${connection.id + ':' + userId}, 0))`);
      const [company] = await tx.select({ tradeName: companies.tradeName }).from(companies)
        .innerJoin(companyUsers, and(eq(companyUsers.companyId, companies.id), eq(companyUsers.userId, userId))).innerJoin(users, eq(users.id, companyUsers.userId))
        .where(and(eq(companies.id, companyId), eq(companies.status, 'ACTIVE'), companyOperational(companies.id), eq(companyUsers.status, 'ACTIVE'), eq(users.status, 'ACTIVE'))).limit(1);
      if (!company) throw new NotFoundException('Empresa não encontrada ou acesso indisponível');
      const [association] = await tx.select({ id: whatsappLinkCompanies.id }).from(whatsappLinkCompanies)
        .where(and(eq(whatsappLinkCompanies.connectionId, connection.id), eq(whatsappLinkCompanies.userId, userId), eq(whatsappLinkCompanies.companyId, companyId), eq(whatsappLinkCompanies.status, 'ACTIVE'))).limit(1);
      if (association) throw new ConflictException('Esta empresa já possui um WhatsApp vinculado. Desconecte nesta empresa antes de trocar o número.');
      if (mode === 'EXISTING_NUMBER') {
        if (!input.linkId) throw new BadRequestException('Selecione um número verificado');
        const [identity] = await tx.select({ id: whatsappLinks.id }).from(whatsappLinks)
          .where(and(eq(whatsappLinks.id, input.linkId), eq(whatsappLinks.connectionId, connection.id), eq(whatsappLinks.userId, userId), eq(whatsappLinks.status, 'ACTIVE'))).limit(1);
        if (!identity) throw new BadRequestException('Este número não está disponível para seu usuário');
      } else if (input.linkId) throw new BadRequestException('Não selecione um vínculo no modo de outro número');
      await tx.update(whatsappLinkChallenges).set({ status: 'CANCELED', updatedAt: new Date() })
        .where(and(eq(whatsappLinkChallenges.connectionId, connection.id), eq(whatsappLinkChallenges.userId, userId), eq(whatsappLinkChallenges.companyId, companyId), inArray(whatsappLinkChallenges.status, ['PENDING', 'CANDIDATE'])));
      const token = randomBytes(18).toString('base64url'), expiresAt = new Date(Date.now() + 10 * 60_000);
      const [challenge] = await tx.insert(whatsappLinkChallenges).values({ connectionId: connection.id, userId, companyId, tokenHash: hashToken(token), activationId: connection.activationId, expiresAt, mode, expectedLinkId: mode === 'EXISTING_NUMBER' ? input.linkId : null }).returning({ id: whatsappLinkChallenges.id });
      const text = `Quero vincular minha empresa ${company.tradeName} ao meu secretário virtual, meu código é ${token}.`;
      return { challengeId: challenge.id, expiresAt: expiresAt.toISOString(), waLink: `https://wa.me/${connection.displayPhoneNumber}?text=${encodeURIComponent(text)}`, displayPhoneNumber: connection.displayPhoneNumber, instruction: 'Escaneie o QR Code e envie a mensagem pronta no WhatsApp.' };
    });
  }

  async challengeStatus(userId: string, companyId: string, challengeId: string) {
    const [challenge] = await this.database.db.select({ id: whatsappLinkChallenges.id, status: whatsappLinkChallenges.status, expiresAt: whatsappLinkChallenges.expiresAt, candidatePhoneE164: whatsappLinkChallenges.candidatePhoneE164 })
      .from(whatsappLinkChallenges).where(and(eq(whatsappLinkChallenges.id, challengeId), eq(whatsappLinkChallenges.userId, userId), eq(whatsappLinkChallenges.companyId, companyId))).limit(1);
    if (!challenge) throw new NotFoundException('Vínculo temporário não encontrado');
    if (challenge.expiresAt <= new Date() && ['PENDING', 'CANDIDATE'].includes(challenge.status)) {
      await this.database.db.update(whatsappLinkChallenges).set({ status: 'EXPIRED', updatedAt: new Date() }).where(and(eq(whatsappLinkChallenges.id, challenge.id), inArray(whatsappLinkChallenges.status, ['PENDING', 'CANDIDATE'])));
      return { ...challenge, status: 'EXPIRED' };
    }
    return challenge;
  }

  /** `chatId` é o chat do evento autenticado (WAHA). Fica no desafio como prova; só a confirmação o promove a alias. */
  async captureCandidate(connectionId: string, senderId: string, phoneE164: string | null, text: string, chatId: string | null = null) {
    const token = connectionToken(text);
    if (!token) return null;
    const active = await this.connections.active();
    return this.database.db.transaction(async (tx) => {
      const rejected = { accepted: false, message: 'Não foi possível usar esse código de vínculo. Gere outro QR Code no GestãoNF.' };
      // Só a ativação vigente aceita candidato: desafio de outra geração ou de outra conexão não vale.
      if (!active || active.id !== connectionId) return rejected;
      const [challenge] = await tx.select().from(whatsappLinkChallenges).where(and(eq(whatsappLinkChallenges.connectionId, connectionId), eq(whatsappLinkChallenges.tokenHash, hashToken(token)))).limit(1).for('update');
      if (!challenge || !['PENDING', 'CANDIDATE'].includes(challenge.status) || challenge.activationId !== active.activationId) return rejected;
      if (challenge.expiresAt <= new Date()) {
        await tx.update(whatsappLinkChallenges).set({ status: 'EXPIRED', updatedAt: new Date() }).where(eq(whatsappLinkChallenges.id, challenge.id));
        return rejected;
      }
      const [owner] = await tx.select({ id: whatsappLinks.id, userId: whatsappLinks.userId }).from(whatsappLinks).where(and(eq(whatsappLinks.connectionId, connectionId), eq(whatsappLinks.senderId, senderId), eq(whatsappLinks.status, 'ACTIVE'))).limit(1);
      if ((challenge.expectedLinkId && owner?.id !== challenge.expectedLinkId) || (owner && owner.userId !== challenge.userId) || (challenge.candidateSenderId && challenge.candidateSenderId !== senderId)) {
        const attempts = challenge.attempts + 1;
        await tx.update(whatsappLinkChallenges).set({ attempts, status: attempts >= 5 ? 'CANCELED' : challenge.status, updatedAt: new Date() }).where(eq(whatsappLinkChallenges.id, challenge.id));
        return { accepted: false, message: 'Use o número escolhido no GestãoNF. Para vincular outro número, gere o QR Code pela opção Vincular outro número.' };
      }
      await tx.update(whatsappLinkChallenges).set({ candidateSenderId: senderId, candidatePhoneE164: phoneE164, candidateChatId: chatId, status: 'CANDIDATE', updatedAt: new Date() }).where(eq(whatsappLinkChallenges.id, challenge.id));
      return { accepted: true, message: 'Recebi sua solicitação de vínculo. Volte ao GestãoNF e confirme o número para concluir com segurança.' };
    });
  }

  async confirm(userId: string, companyId: string, challengeId: string) {
    const active = await this.connections.active();
    try {
      return await this.database.db.transaction(async (tx) => {
        const [initial] = await tx.select({ connectionId: whatsappLinkChallenges.connectionId }).from(whatsappLinkChallenges).where(and(eq(whatsappLinkChallenges.id, challengeId), eq(whatsappLinkChallenges.userId, userId), eq(whatsappLinkChallenges.companyId, companyId))).limit(1);
        if (!initial) throw new NotFoundException('Vínculo temporário não encontrado');
        await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${initial.connectionId + ':' + userId}, 0))`);
        // A linha da conexão é travada antes da do desafio (mesma ordem do corte): o corte espera esta confirmação terminar.
        const [connection] = await tx.select({ id: whatsappConnections.id, status: whatsappConnections.status, activationId: whatsappConnections.activationId })
          .from(whatsappConnections).where(eq(whatsappConnections.id, initial.connectionId)).limit(1).for('share');
        const [challenge] = await tx.select().from(whatsappLinkChallenges).where(eq(whatsappLinkChallenges.id, challengeId)).limit(1).for('update');
        const [membership] = await tx.select({ id: users.id }).from(companyUsers).innerJoin(users, eq(users.id, companyUsers.userId)).innerJoin(companies, eq(companies.id, companyUsers.companyId))
          .where(and(eq(companyUsers.companyId, companyId), eq(companyUsers.userId, userId), eq(companyUsers.status, 'ACTIVE'), eq(users.status, 'ACTIVE'), eq(companies.status, 'ACTIVE'), companyOperational(companies.id))).limit(1);
        if (!membership) throw new BadRequestException('Seu usuário não possui acesso ativo a esta empresa');
        if (challenge.status === 'CONFIRMED') {
          const [existing] = await tx.select({ phoneE164: whatsappLinks.phoneE164, verifiedAt: whatsappLinkCompanies.verifiedAt }).from(whatsappLinkCompanies).innerJoin(whatsappLinks, eq(whatsappLinks.id, whatsappLinkCompanies.linkId))
            .where(and(eq(whatsappLinkCompanies.challengeId, challenge.id), eq(whatsappLinkCompanies.status, 'ACTIVE'), eq(whatsappLinks.status, 'ACTIVE'))).limit(1);
          if (!existing) throw new BadRequestException('Este vínculo foi removido. Gere outro QR Code.');
          return { linked: true, ...existing };
        }
        if (challenge.status !== 'CANDIDATE' || !challenge.candidateSenderId) throw new BadRequestException('Envie primeiro a mensagem pronta pelo WhatsApp');
        if (!active || !connection || connection.id !== active.id || connection.status !== 'ACTIVE' || !connection.activationId || connection.activationId !== challenge.activationId) {
          throw new BadRequestException('Este QR Code não vale mais. Gere outro para continuar');
        }
        if (challenge.expiresAt <= new Date()) throw new BadRequestException('Este QR Code expirou. Gere outro para continuar');
        const [owner] = await tx.select().from(whatsappLinks).where(and(eq(whatsappLinks.connectionId, challenge.connectionId), eq(whatsappLinks.senderId, challenge.candidateSenderId), eq(whatsappLinks.status, 'ACTIVE'))).limit(1);
        if (owner && owner.userId !== userId) throw new ConflictException('Este WhatsApp já está vinculado a outro usuário');
        if (challenge.expectedLinkId && owner?.id !== challenge.expectedLinkId) throw new BadRequestException('O número escolhido não está mais disponível');
        const [association] = await tx.select({ id: whatsappLinkCompanies.id }).from(whatsappLinkCompanies).where(and(eq(whatsappLinkCompanies.connectionId, challenge.connectionId), eq(whatsappLinkCompanies.userId, userId), eq(whatsappLinkCompanies.companyId, companyId), eq(whatsappLinkCompanies.status, 'ACTIVE'))).limit(1);
        if (association) throw new ConflictException('Esta empresa já possui um número vinculado');
        const link = owner ?? (await tx.insert(whatsappLinks).values({ connectionId: challenge.connectionId, userId, senderId: challenge.candidateSenderId, senderIdKind: challenge.candidateChatId ? 'PHONE' : 'WA_ID', phoneE164: challenge.candidatePhoneE164 }).returning())[0];
        // Consistência de alias e vínculo na mesma transação da confirmação.
        if (challenge.candidateChatId) await this.bindAlias(tx, link, challenge.candidateChatId);
        const [companyLink] = await tx.insert(whatsappLinkCompanies).values({ linkId: link.id, connectionId: link.connectionId, userId, companyId, challengeId: challenge.id }).returning();
        await tx.insert(whatsappSessions).values({ linkId: link.id, userId }).onConflictDoNothing();
        await tx.insert(whatsappConsentEvents).values({ linkId: link.id, companyLinkId: companyLink.id, event: 'GRANTED', source: 'WEB', actorUserId: userId });
        await tx.update(whatsappLinkChallenges).set({ status: 'CONFIRMED', confirmedAt: new Date(), updatedAt: new Date() }).where(eq(whatsappLinkChallenges.id, challenge.id));
        return { linked: true, phoneE164: link.phoneE164, verifiedAt: companyLink.verifiedAt };
      });
    } catch (error) {
      const detail = error as { code?: string; cause?: { code?: string } };
      if (detail.code === '23505' || detail.cause?.code === '23505') throw new ConflictException('Este número ou esta empresa já foi vinculado. Atualize a tela.');
      throw error;
    }
  }

  /**
   * Promove o chat `@lid` declarado pelo candidato a alias ativo do vínculo. Só a confirmação do usuário chega aqui.
   * Um alias ativo de outro vínculo recusa a confirmação; um alias anterior do mesmo vínculo é revogado e substituído.
   */
  private async bindAlias(tx: Tx, link: { id: string; connectionId: string; userId: string }, chatId: string) {
    if (!/^[0-9]{5,30}@lid$/.test(chatId)) return; // `@c.us` é o próprio telefone do vínculo
    await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${aliasLockKey(link.connectionId, chatId)}, 0))`);
    const [existing] = await tx.select({ id: whatsappIdentityAliases.id, linkId: whatsappIdentityAliases.linkId }).from(whatsappIdentityAliases)
      .where(and(eq(whatsappIdentityAliases.connectionId, link.connectionId), eq(whatsappIdentityAliases.aliasChatId, chatId), eq(whatsappIdentityAliases.status, 'ACTIVE'))).limit(1);
    if (existing) {
      if (existing.linkId === link.id) return;
      throw new ConflictException('Este endereço do WhatsApp já está vinculado a outro usuário');
    }
    await this.revokeAliases(tx, link.id);
    await tx.insert(whatsappIdentityAliases).values({ connectionId: link.connectionId, linkId: link.id, userId: link.userId, aliasChatId: chatId, source: 'CONFIRMATION' });
  }

  /** Alias revogado é histórico: não reconhece nem autoriza ninguém. */
  private async revokeAliases(tx: Pick<Tx, 'update'>, linkId: string) {
    await tx.update(whatsappIdentityAliases).set({ status: 'REVOKED', revokedAt: new Date(), updatedAt: new Date() })
      .where(and(eq(whatsappIdentityAliases.linkId, linkId), eq(whatsappIdentityAliases.status, 'ACTIVE')));
  }

  /** Encerra conversas abertas do vínculo (de uma empresa, ou todas) e invalida as propostas que aguardavam confirmação. */
  private async revokeConversations(tx: Pick<DatabaseService['db'], 'update'>, linkId: string, companyLinkId?: string) {
    const closed = await tx.update(neroConversations).set({ status: 'CLOSED', closedAt: new Date(), closedReason: 'LINK_REVOKED', updatedAt: new Date() })
      .where(and(eq(neroConversations.linkId, linkId), ne(neroConversations.status, 'CLOSED'), ...(companyLinkId ? [eq(neroConversations.companyLinkId, companyLinkId)] : [])))
      .returning({ id: neroConversations.id });
    if (closed.length) {
      await tx.update(assistantActions).set({ status: 'SUPERSEDED', updatedAt: new Date() })
        .where(and(inArray(assistantActions.conversationId, closed.map((item) => item.id)), eq(assistantActions.status, 'AWAITING_CONFIRMATION')));
    }
  }

  async disconnect(userId: string, companyId: string) {
    const connection = await this.connections.active();
    if (!connection) return;
    await this.database.db.transaction(async (tx) => {
      await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${connection.id + ':' + userId}, 0))`);
      await tx.update(whatsappLinkChallenges).set({ status: 'CANCELED', updatedAt: new Date() }).where(and(eq(whatsappLinkChallenges.connectionId, connection.id), eq(whatsappLinkChallenges.userId, userId), eq(whatsappLinkChallenges.companyId, companyId), inArray(whatsappLinkChallenges.status, ['PENDING', 'CANDIDATE'])));
      const [association] = await tx.update(whatsappLinkCompanies).set({ status: 'REVOKED', revokedAt: new Date(), updatedAt: new Date() }).where(and(eq(whatsappLinkCompanies.connectionId, connection.id), eq(whatsappLinkCompanies.userId, userId), eq(whatsappLinkCompanies.companyId, companyId), eq(whatsappLinkCompanies.status, 'ACTIVE'))).returning();
      if (!association) return;
      await this.revokeConversations(tx, association.linkId, association.id);
      await tx.update(whatsappRequests).set({ status: 'CANCELED', updatedAt: new Date() }).where(and(eq(whatsappRequests.companyLinkId, association.id), inArray(whatsappRequests.status, ['AWAITING_COMPANY', 'AWAITING_REPLY', 'READY', 'PROCESSING'])));
      await tx.update(whatsappOutboundMessages).set({ status: 'CANCELED', failureReason: 'Vínculo empresarial removido', updatedAt: new Date() }).where(and(eq(whatsappOutboundMessages.companyLinkId, association.id), inArray(whatsappOutboundMessages.status, ['QUEUED', 'SENDING'])));
      await tx.insert(whatsappConsentEvents).values({ linkId: association.linkId, companyLinkId: association.id, event: 'REVOKED', source: 'WEB', actorUserId: userId });
      const [remaining] = await tx.select({ id: whatsappLinkCompanies.id }).from(whatsappLinkCompanies).where(and(eq(whatsappLinkCompanies.linkId, association.linkId), eq(whatsappLinkCompanies.status, 'ACTIVE'))).limit(1);
      if (!remaining) {
        await this.revokeConversations(tx, association.linkId);
        await this.revokeAliases(tx, association.linkId);
        await tx.update(whatsappLinks).set({ status: 'REVOKED', revokedAt: new Date(), updatedAt: new Date() }).where(eq(whatsappLinks.id, association.linkId));
        await tx.update(whatsappSessions).set({ mode: 'PAUSED', activeCompanyId: null, updatedAt: new Date() }).where(eq(whatsappSessions.linkId, association.linkId));
        await tx.update(whatsappRequests).set({ status: 'CANCELED', updatedAt: new Date() }).where(and(eq(whatsappRequests.linkId, association.linkId), inArray(whatsappRequests.status, ['AWAITING_COMPANY', 'AWAITING_REPLY', 'READY', 'PROCESSING'])));
      }
    });
  }

  /** Há um QR deste remetente aguardando confirmação na web? */
  async hasPendingCandidate(connectionId: string, senderId: string) {
    const [challenge] = await this.database.db.select({ id: whatsappLinkChallenges.id }).from(whatsappLinkChallenges)
      .where(and(eq(whatsappLinkChallenges.connectionId, connectionId), eq(whatsappLinkChallenges.candidateSenderId, senderId), eq(whatsappLinkChallenges.status, 'CANDIDATE'), gt(whatsappLinkChallenges.expiresAt, new Date()))).limit(1);
    return Boolean(challenge);
  }

  async disconnectNumber(linkId: string, userId: string) {
    await this.database.db.transaction(async (tx) => {
      const [identity] = await tx.select().from(whatsappLinks).where(and(eq(whatsappLinks.id, linkId), eq(whatsappLinks.userId, userId))).limit(1);
      if (!identity) return;
      await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${identity.connectionId + ':' + userId}, 0))`);
      const associations = await tx.update(whatsappLinkCompanies).set({ status: 'REVOKED', revokedAt: new Date(), updatedAt: new Date() })
        .where(and(eq(whatsappLinkCompanies.linkId, linkId), eq(whatsappLinkCompanies.status, 'ACTIVE'))).returning();
      await tx.update(whatsappLinkChallenges).set({ status: 'CANCELED', updatedAt: new Date() })
        .where(and(eq(whatsappLinkChallenges.expectedLinkId, linkId), inArray(whatsappLinkChallenges.status, ['PENDING', 'CANDIDATE'])));
      await tx.update(whatsappRequests).set({ status: 'CANCELED', updatedAt: new Date() })
        .where(and(eq(whatsappRequests.linkId, linkId), inArray(whatsappRequests.status, ['AWAITING_COMPANY', 'AWAITING_REPLY', 'READY', 'PROCESSING'])));
      await tx.update(whatsappOutboundMessages).set({ status: 'CANCELED', failureReason: 'Número desconectado', updatedAt: new Date() })
        .where(and(eq(whatsappOutboundMessages.linkId, linkId), inArray(whatsappOutboundMessages.status, ['QUEUED', 'SENDING'])));
      await this.revokeConversations(tx, linkId);
      await this.revokeAliases(tx, linkId);
      await tx.update(whatsappLinks).set({ status: 'REVOKED', revokedAt: new Date(), updatedAt: new Date() }).where(eq(whatsappLinks.id, linkId));
      await tx.update(whatsappSessions).set({ mode: 'PAUSED', activeCompanyId: null, updatedAt: new Date() }).where(eq(whatsappSessions.linkId, linkId));
      await tx.insert(whatsappConsentEvents).values([
        ...associations.map((association) => ({ linkId, companyLinkId: association.id, event: 'REVOKED', source: 'WHATSAPP', actorUserId: userId })),
        { linkId, companyLinkId: null, event: 'REVOKED', source: 'WHATSAPP', actorUserId: userId },
      ]);
    });
  }

  private async chatBelongsToLink(connectionId: string, linkId: string, senderId: string, chatId: string) {
    if (chatId === `${senderId}@c.us`) return true;
    const [alias] = await this.database.db.select({ id: whatsappIdentityAliases.id }).from(whatsappIdentityAliases)
      .where(and(eq(whatsappIdentityAliases.connectionId, connectionId), eq(whatsappIdentityAliases.linkId, linkId), eq(whatsappIdentityAliases.aliasChatId, chatId), eq(whatsappIdentityAliases.status, 'ACTIVE'))).limit(1);
    return Boolean(alias);
  }

  async canSend(message: { linkId: string | null; connectionId: string; recipientId: string; companyId: string | null; companyLinkId: string | null; requestId: string | null; conversationId?: string | null; chatId?: string | null }) {
    if (!message.linkId) return !message.companyId && !message.companyLinkId && !message.requestId && !message.conversationId;
    const [identity] = await this.database.db.select({ userId: whatsappLinks.userId }).from(whatsappLinks).innerJoin(users, eq(users.id, whatsappLinks.userId))
      .where(and(eq(whatsappLinks.id, message.linkId), eq(whatsappLinks.connectionId, message.connectionId), eq(whatsappLinks.senderId, message.recipientId), eq(whatsappLinks.status, 'ACTIVE'), eq(users.status, 'ACTIVE'))).limit(1);
    if (!identity) return false;
    // Conteúdo restrito só vai ao chat comprovado do vínculo: o próprio telefone ou um alias ativo.
    if (message.chatId && !await this.chatBelongsToLink(message.connectionId, message.linkId, message.recipientId, message.chatId)) return false;
    const eligible = await this.eligibleCompanies(message.linkId, identity.userId);
    if (message.companyId && !eligible.some((item) => item.companyId === message.companyId && item.companyLinkId === message.companyLinkId)) return false;
    if (message.companyLinkId && !message.companyId) return false;
    if (message.conversationId) {
      const [conversation] = await this.database.db.select({ companyId: neroConversations.companyId, companyLinkId: neroConversations.companyLinkId, companyScope: neroConversations.companyScope })
        .from(neroConversations).where(and(eq(neroConversations.id, message.conversationId), eq(neroConversations.linkId, message.linkId), eq(neroConversations.userId, identity.userId))).limit(1);
      if (!conversation) return false;
      // Escopo da conversa: perder qualquer empresa dele bloqueia toda saída, inclusive as já enfileiradas (revogação pela web, pelo admin ou por perda do nero.use).
      if (conversation.companyScope) {
        if (!conversation.companyScope.every((id) => eligible.some((item) => item.companyLinkId === id))) return false;
        return !message.companyLinkId || conversation.companyScope.includes(message.companyLinkId);
      }
      // Conversa legada, sem escopo: a empresa da saída precisa ser a do foco.
      if (message.companyId) return conversation.companyId === message.companyId && conversation.companyLinkId === message.companyLinkId;
      return true;
    }
    if (message.requestId) {
      const [request] = await this.database.db.select().from(whatsappRequests).where(and(eq(whatsappRequests.id, message.requestId), eq(whatsappRequests.linkId, message.linkId), eq(whatsappRequests.userId, identity.userId))).limit(1);
      if (!request || ['CANCELED', 'EXPIRED'].includes(request.status)) return false;
      if (message.companyId) return request.companyId === message.companyId && request.companyLinkId === message.companyLinkId;
      return request.status === 'AWAITING_COMPANY' && request.expiresAt > new Date() && request.options.every((option) => eligible.some((item) => item.companyLinkId === option.companyLinkId));
    }
    return !message.companyId;
  }
}
