// backend/tests/rls/nero-tool-context.test.ts
import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { tenantContextOf, type ExecutionContext } from '../../src/assistant/execution-context.js';
import { ToolRegistry } from '../../src/assistant/tools/registry.js';
import type { ReadTool } from '../../src/assistant/tools/types.js';
import { currentContext } from '../../src/database/tenant-context.js';

const ctx = { userId: randomUUID(), companyId: randomUUID() } as ExecutionContext;
// Sonda: devolve o contexto visto depois de um await (cast só de teste; o tipo real exige mais campos).
const probe = { kind: 'READ', name: 'sonda_contexto', description: 'teste', parameters: {}, permission: 'customers.access',
  run: async () => { await Promise.resolve(); return { output: { context: currentContext() ?? null } }; } } as unknown as ReadTool;

describe('R16: ferramentas de leitura do Nero', () => {
  it('tenantContextOf monta o contexto de usuário com a empresa da execução', () => {
    expect(tenantContextOf(ctx)).toEqual({ kind: 'user', userId: ctx.userId, companyIds: [ctx.companyId] });
  });
  it('toda leitura registrada roda sob o contexto, por qualquer caminho de acesso', async () => {
    const registry = new ToolRegistry().registerRead(probe);
    const [tool] = registry.all() as ReadTool[];
    const result = (await tool.run(ctx, {} as never)) as unknown as { output: { context: unknown } };
    // runWithContext normaliza o contexto com `accountIds: []` (Spec RLS 01, R1).
    expect(result.output.context).toEqual({ ...tenantContextOf(ctx), accountIds: [] });
    expect(currentContext()).toBeUndefined();
  });
});
