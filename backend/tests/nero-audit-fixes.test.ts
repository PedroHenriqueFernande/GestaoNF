// Correções da auditoria de conversa do Nero (Spec de 12/12/2026): partes puras, sem banco de teste próprio.
import { describe, expect, it } from 'vitest';
import { burstDecision, burstQuote } from '../src/assistant/actions/waha-action-command.js';
import { DecisionClassifier } from '../src/assistant/actions/decision-classifier.js';
import type { ModelRequest, ModelResponse, NeroModel } from '../src/assistant/model/nero-model.js';
import { buildInstructions, NERO_PROMPT_VERSION } from '../src/assistant/prompt.js';
import { createSalesListTool } from '../src/assistant/tools/sales-tools.js';

describe('burstDecision (D1, D2a)', () => {
  it('um item equivale à lista fixa', () => {
    expect(burstDecision(['Sim!'])).toEqual({ kind: 'VERB', verb: 'CONFIRMAR' });
    expect(burstDecision(['cancela'])).toEqual({ kind: 'VERB', verb: 'CANCELAR' });
    expect(burstDecision(['quanto vendi hoje?'])).toBeNull();
  });

  it('rajada homogênea do vocabulário decide com o verbo comum', () => {
    expect(burstDecision(['Sim', 'Sim', 'Sim', 'Sim'])).toEqual({ kind: 'VERB', verb: 'CONFIRMAR' });
    expect(burstDecision(['sim', 'pode gravar', 'mete bronca 👍'])).toEqual({ kind: 'VERB', verb: 'CONFIRMAR' });
    expect(burstDecision(['corrige', 'tá errado'])).toEqual({ kind: 'VERB', verb: 'CORRIGIR' });
  });

  it('verbos diferentes no vocabulário são conflito', () => {
    expect(burstDecision(['sim', 'não'])).toEqual({ kind: 'CONFLICT' });
    expect(burstDecision(['pode', 'corrige'])).toEqual({ kind: 'CONFLICT' });
  });

  it('qualquer mensagem fora do vocabulário (ou lista vazia) não decide aqui', () => {
    expect(burstDecision(['1 milhão de sim', 'Sim'])).toBeNull();
    expect(burstDecision(['sim', 'e cadastra também o serviço X'])).toBeNull();
    expect(burstDecision([])).toBeNull();
  });
});

describe('burstQuote (D3b)', () => {
  it('sem citação: undefined', () => expect(burstQuote([undefined, undefined])).toBeUndefined());
  it('citações iguais: o ID', () => expect(burstQuote([undefined, 'ABC', 'ABC'])).toBe('ABC'));
  it('citações divergentes: null', () => expect(burstQuote(['ABC', 'DEF'])).toBeNull());
  it('alguma citação sem ID utilizável: null', () => expect(burstQuote(['ABC', null])).toBeNull());
});

class CapturingModel implements NeroModel {
  readonly name = 'captura';
  requests: ModelRequest[] = [];
  constructor(private readonly reply: string) {}
  enabled() { return true; }
  async respond(request: ModelRequest): Promise<ModelResponse> {
    this.requests.push(request);
    return { output: [], outputText: this.reply, usage: null };
  }
}

describe('DecisionClassifier com rajada (R1.7)', () => {
  it('recebe o texto juntado e as regras de várias linhas, sem travessão', async () => {
    const model = new CapturingModel('CONFIRMAR');
    expect(await new DecisionClassifier(model).classify('1 milhão de sim\nSim')).toBe('CONFIRMAR');
    const { instructions, input } = model.requests[0];
    expect(input).toEqual([{ role: 'user', content: JSON.stringify('1 milhão de sim\nSim') }]);
    expect(instructions).toContain('A resposta pode ter várias mensagens seguidas, uma por linha. Classifique o conjunto.');
    expect(instructions).toContain('CONFIRMAR só quando todas as linhas apenas autorizam gravar (ex.: "1 milhão de sim" e "Sim").');
    expect(instructions).toContain('"sim" junto com acréscimo ou mudança na proposta (ex.: "sim" e "inclui também o serviço X") é CORRIGIR. "sim" junto com outro assunto (ex.: "sim" e "quanto vendi hoje?") é OUTRO. "sim" junto com "não" é OUTRO.');
    expect(String(instructions)).not.toMatch(/[\u2013\u2014]/);
  });
});

describe('prompt: correções da auditoria (R2 a R7)', () => {
  const pending = [{ empresa: 'Alfa', resumo: 'Posso gravar na *Alfa*?' }];
  const base = { companies: [{ label: 'Alfa', today: '2026-12-12' }], focus: 'Alfa', canWrite: true, pendingSummaries: [] as typeof pending };
  const text = { ...base, confirmation: 'TEXT' as const };
  const buttons = { ...base, confirmation: 'BUTTONS' as const };
  const many = { ...text, companies: [{ label: 'Alfa', today: '2026-12-12' }, { label: 'Beta', today: '2026-12-12' }] };
  const NEVER_PF_PJ = '- Nunca pergunte se o cliente é pessoa física ou jurídica, em nenhuma situação: o tipo vem do CPF/CNPJ, que é opcional. Se o usuário disser o tipo sem informar CPF/CNPJ, siga sem ele.';

  it('R2: a única menção a PF/PJ é a regra de nunca perguntar, em todas as variantes', () => {
    for (const input of [text, buttons, many, { ...text, pendingSummaries: pending }]) {
      const lines = buildInstructions(input).split('\n').filter((line) => /pessoa f[ií]sica|jur[ií]dica/i.test(line));
      expect(lines).toEqual([NEVER_PF_PJ]);
    }
    expect(buildInstructions(text)).toContain('- Para cadastrar cliente basta o nome; CPF/CNPJ, telefone e e-mail são opcionais');
  });

  it('R3: propõe com os dados mínimos e não confirma áudio antes de propor', () => {
    const out = buildInstructions(text);
    expect(out).toContain('- Quando faltar informação para uma operação, pergunte de uma vez só o que falta, em poucas palavras. Com os dados mínimos de cada operação, proponha logo: o resumo da proposta é onde o usuário confere e corrige.');
    expect(out).toContain('- Se o pedido admitir mais de uma leitura e o resumo mostrar a escolhida (por exemplo, "600 em 3 parcelas"), proponha pela leitura mais provável, sem perguntar antes. Pergunte antes só o que falta para a operação ou o que o resumo não mostra.');
    expect(out).toContain('Não peça para confirmar grafia, número ou valor antes de propor: use o que entendeu, e o usuário confere no resumo. O e-mail segue a regra própria.');
    expect(out).not.toContain('uma ou duas coisas por vez');
    expect(out).not.toContain('confirme com o usuário antes de usar');
  });

  it('R4, R5 e R6: buscas, recém-gravado, juros e anexo', () => {
    const out = buildInstructions(text);
    expect(out).toContain('- Os registros de busca desta conversa ("Busca de clientes ...", "Busca de serviços ...") valem enquanto nada foi gravado depois deles. Não repita uma busca com o mesmo termo; busque de novo só com um termo diferente (por exemplo, grafia corrigida) ou depois de uma gravação.');
    expect(out).toContain('- Quando o usuário falar de algo que acabou de ser gravado nesta conversa sem dizer o quê ("atualiza aí", "eu tirei", "cancelei"), consulte primeiro o que foi gravado (por exemplo, consultar_venda do pedido gravado) e diga a situação atual. Não ofereça inativar, alterar ou excluir outra coisa que ele não pediu.');
    expect(out).toContain('- Juros e multa por atraso não são configurados na venda. Se o usuário citar essas condições num lançamento, diga isso numa frase curta quando for responder e registre a condição, como ele disse, em observacoes de criar_venda: o resumo mostra as observações para ele conferir.');
    expect(out).toContain('- Se nesta conversa houver arquivo recebido e ainda não anexado e o usuário pedir uma venda ou um rascunho novo, inclua na mesma proposta anexar_arquivo com {"$ref": n} da venda e o número do arquivo: o resumo mostra o anexo para ele conferir.');
  });

  it('R7: confirmação por texto manda reapresentar e nunca pedir "sim" solto; botões não citam a ferramenta', () => {
    const out = buildInstructions(text);
    expect(out).toContain('responda numa frase curta, sem pedir "sim", e chame reapresentar_proposta');
    expect(out).toContain('Se a mensagem junta uma resposta afirmativa com outro assunto, responda o assunto e chame reapresentar_proposta.');
    expect(out).toContain('Se junta a afirmativa com uma mudança ou um acréscimo na proposta, prepare uma nova proposta completa com tudo.');
    expect(out).not.toContain('peça que responda');
    expect(buildInstructions({ ...buttons, pendingSummaries: pending })).not.toContain('reapresentar_proposta');
  });

  it('R7: o lembrete da pendente não reapresenta (uma e várias empresas)', () => {
    expect(buildInstructions({ ...text, pendingSummaries: pending })).toContain('Não chame reapresentar_proposta só para lembrar.');
    expect(buildInstructions({ ...many, pendingSummaries: [pending[0], { empresa: 'Beta', resumo: 'Posso gravar na *Beta*?' }] })).toContain('Não chame reapresentar_proposta só para lembrar.');
  });

  it('D16: a versão do prompt é a da auditoria', () => {
    expect(NERO_PROMPT_VERSION.slice(0, 10) >= '2026-12-12').toBe(true);
  });
});

describe('consultar_vendas (R5)', () => {
  const tool = createSalesListTool(undefined as never, undefined as never);
  it('o enum troca TODAS por NAO_CANCELADAS e a descrição explica as canceladas', () => {
    const situacao = (tool.parameters as { properties: { situacao: { enum: string[] } } }).properties.situacao;
    expect(situacao.enum).toEqual(['CONFIRMADAS', 'RASCUNHOS', 'CANCELADAS', 'NAO_CANCELADAS']);
    expect(tool.description).toContain('NAO_CANCELADAS traz confirmadas e rascunhos; para ver canceladas use CANCELADAS.');
  });
  it('TODAS é recusado na validação, antes de qualquer consulta', async () => {
    await expect(tool.run({ today: '2026-12-12' } as never, { periodo: 'SEM_PERIODO', inicio: null, fim: null, situacao: 'TODAS', busca: null, escopo: 'EMPRESA' })).rejects.toThrow(/Argumentos inválidos: situacao/);
  });
});
