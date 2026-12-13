// backend/src/assistant/tools/types.ts
import type { z } from 'zod';
import type { DbExecutor } from '../db-types.js';
import type { ToolPermission } from '../../permissions/actor.js';
import type { ExecutionContext } from '../execution-context.js';
import type { OutboundDocument } from '../../whatsapp/whatsapp-outbound.service.js';
import type { NfseEnvironment } from '../../fiscal/nfse-environments.js';

export type ToolControl = { kind: 'NEW_TOPIC' };

/** Documento enviado com a resposta do turno. O título é uma legenda curta, sem IDs. */
export type OutgoingDocument = OutboundDocument & { title: string };

/** output vai para o modelo; memory é o resumo curto que fica no histórico da conversa. */
export type ToolResult = { output: Record<string, unknown>; memory: string; control?: ToolControl; documents?: OutgoingDocument[] };

export type ReadTool = {
  kind: 'READ';
  name: string;
  description: string;
  /** JSON Schema estrito (strict: true na OpenAI): todos os campos em required e additionalProperties false. */
  parameters: Record<string, unknown>;
  /** Permissão exigida (Spec 9). Filtra o catálogo enviado ao modelo. */
  permission: ToolPermission;
  /** Ferramenta da conversa, não de uma empresa: dispensa o parâmetro `empresa` (Spec D14). */
  scope?: 'CONVERSATION';
  /** O orquestrador aplica o limite de documentos do turno antes de executar a ferramenta. */
  sendsDocument?: true;
  /** Entrega arquivo (PDF, XML, CSV): fora do catálogo em empresa só leitura (Spec Planos 11.5). */
  delivers?: 'file';
  /** Quantos documentos a chamada pode gerar (padrão 1). O orquestrador recusa antes de rodar se passar do limite do turno (D21). */
  documentCost?(args: unknown): number;
  run(ctx: ExecutionContext, args: unknown): Promise<ToolResult>;
};

export type OperationOptions = {
  idempotencyKey: string; dryRun: boolean; expectedVersion?: string;
  /** Ação do lote. No ensaio é um id provisório que não existe no banco: só use fora do ensaio. */
  actionId?: string;
};

/** Operação fiscal do resultado (Spec Nero NFS-e 8.7): regras do lote, pergunta do resumo e aviso de acompanhamento. */
export type FiscalOperation = { kind: 'ISSUE' | 'SUBSTITUTION' | 'CANCELLATION'; environment: NfseEnvironment; notes?: number };

/** Evento do domínio emitido na confirmação, depois que a transação é commitada. */
export type OperationLog = { event: string } & Record<string, unknown>;

/** `summary`: linha do resumo calculada no ensaio; `version`: versão lida no ensaio; `versionKey`: chave do registro versionado (padrão: entityId). */
export type OperationResult = {
  entityId: string | null;
  label: string;
  summary?: string;
  version?: string;
  versionKey?: string;
  /** Condição do resultado que precisa coincidir com o ensaio, além da versão do registro. */
  confirmationKey?: string;
  fiscal?: FiscalOperation;
  logs?: OperationLog[];
};

export type WriteOperation<A = any> = {
  kind: 'WRITE';
  name: string;
  /** Descreve a operação e os campos de "dados" esperados, para o modelo. */
  description: string;
  schema: z.ZodType<A>;
  /** Namespace do cadastro para controlar a primeira alteração de cada entidade no lote. */
  versionScope?: string;
  /** Alterações exigem a versão obtida pelo servidor no ensaio, nunca enviada pelo modelo. */
  requiresVersion?: boolean;
  /** Chave do registro versionado a partir dos argumentos (padrão: args.id). Use quando o registro é identificado por outro dado, como o número do pedido. */
  versionKey?(args: A): string;
  /** Permissão exigida (Spec 9). Conferida ao propor e de novo ao confirmar, em `ActionService.runOperations`. */
  permission: ToolPermission;
  /** D23: a operação trava a empresa para trabalho fiscal; o lote que a contém trava a empresa antes da primeira operação. */
  lockCompanyFirst?: true;
  /** Spec RLS 01, R15: operação de gestão do titular; a transação da ação ganha o contexto da contratação (só para o titular). */
  accountScope?: true;
  /** Uma linha em português, sem IDs. args ainda pode conter {"$ref": n}; labels são os rótulos das operações do lote. */
  summarize(args: Record<string, unknown>, labels: string[]): string;
  /**
   * Executa dentro da transação recebida. Em dryRun a transação é revertida depois;
   * operações com efeito externo (ex.: emissão fiscal) só validam quando dryRun = true.
   */
  execute(tx: DbExecutor, ctx: ExecutionContext, args: A, options: OperationOptions): Promise<OperationResult>;
  /**
   * Preparo com I/O externo, fora da transação, só na confirmação. Recebe os argumentos como foram propostos (podem ter
   * `{"$ref": n}`, resolvidos só dentro da transação). Devolve como desfazer se a confirmação não executar.
   */
  beforeConfirm?(ctx: ExecutionContext, rawArgs: Record<string, unknown>): Promise<{ undo(): Promise<void> }>;
};
