// backend/src/assistant/tools/registry.ts
import { toolAllowed } from '../../permissions/actor.js';
import { runWithContext } from '../../database/tenant-context.js';
import { tenantContextOf, type ExecutionContext } from '../execution-context.js';
import type { ReadTool, WriteOperation } from './types.js';

/** Empresa só leitura consulta, mas não recebe ferramenta que entrega arquivo (Spec Planos 11.5). Também vale por empresa dentro do turno de "todas". */
export const readOnlyDenies = (ctx: Pick<ExecutionContext, 'actor'>, tool: Pick<ReadTool, 'delivers'>) => ctx.actor.access === 'READ_ONLY' && tool.delivers === 'file';

export class ToolRegistry {
  private readonly reads = new Map<string, ReadTool>();
  private readonly writes = new Map<string, WriteOperation>();

  registerRead(tool: ReadTool) {
    if (this.reads.has(tool.name) || this.writes.has(tool.name)) throw new Error(`Ferramenta duplicada: ${tool.name}`);
    // R16: a leitura roda sob o contexto da execução por qualquer caminho (orquestrador, testes, "TODAS" empresa por empresa).
    this.reads.set(tool.name, { ...tool, run: (ctx, args) => runWithContext(tenantContextOf(ctx), () => tool.run(ctx, args)) });
    return this;
  }

  registerWrite(operation: WriteOperation) {
    if (this.reads.has(operation.name) || this.writes.has(operation.name)) throw new Error(`Ferramenta duplicada: ${operation.name}`);
    this.writes.set(operation.name, operation);
    return this;
  }

  readTools(ctx: ExecutionContext) {
    return [...this.reads.values()].filter((tool) => toolAllowed(ctx.actor, tool.permission) && !readOnlyDenies(ctx, tool));
  }
  /** Spec Planos 11.5: empresa só leitura não recebe nenhuma operação de escrita. */
  writeOperations(ctx: ExecutionContext) {
    if (ctx.actor.access === 'READ_ONLY') return [];
    return [...this.writes.values()].filter((operation) => toolAllowed(ctx.actor, operation.permission));
  }
  /** Todas as ferramentas registradas, sem filtro (fitness 3 e teste da tabela). */
  all(): (ReadTool | WriteOperation)[] { return [...this.reads.values(), ...this.writes.values()]; }
  write(name: string) { return this.writes.get(name) ?? null; }
}
