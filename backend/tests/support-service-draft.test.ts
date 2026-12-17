import { describe, expect, it } from 'vitest';
import { serviceDraftTool } from '../src/support/tools/service-draft.tool.js';

describe('preparar_cadastro_servico (Spec IBS/CBS 12, D17)', () => {
  const args = { name: 'Consultoria', internalCode: null, description: null, unitLabel: null, suggestedUnitPrice: null, nationalTaxCode: '170101' };

  it('lembra de conferir a aba Fiscal depois de criar e não ganha campos de IBS/CBS', async () => {
    const tool = serviceDraftTool({ prepare: async () => ({}) } as never);
    const result = await tool.run({} as never, args);
    expect(result.output).toMatchObject({
      ok: true, situacao: 'AGUARDANDO_CONFIRMACAO',
      instrucao: 'Peça ao usuário para conferir e clicar em Confirmar no cartão. Nada foi gravado ainda. Depois de criar, lembre de conferir a aba Fiscal do serviço (classificação do IBS/CBS).',
    });
    expect(Object.keys(tool.definition.parameters.properties as object)).toEqual(['name', 'internalCode', 'description', 'unitLabel', 'suggestedUnitPrice', 'nationalTaxCode']);
  });
});
