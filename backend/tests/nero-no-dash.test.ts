// Nenhum travessão nos textos do Nero (Spec Nero sem travessão, seção 7).
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { buildInstructions, NERO_PROMPT_VERSION } from '../src/assistant/prompt.js';
import { dashOutsideToolData, toolOutputsOf } from './nero-eval-dash.js';

const SRC = fileURLToPath(new URL('../src/', import.meta.url));
const DASH = /[–—]/;
const COMMENT_LINE = /^\s*(?:\/\/|\/\*|\*)/;

/** Linhas (a partir de 1) com — ou – fora de linhas de comentário. */
function dashLines(source: string) {
  return source.split('\n').flatMap((line, index) => (DASH.test(line) && !COMMENT_LINE.test(line) ? [index + 1] : []));
}

function tsFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return tsFiles(path);
    return path.endsWith('.ts') ? [path] : [];
  });
}

describe('teste de arquitetura: textos do Nero sem travessão', () => {
  it('controle: acusa o caractere fora de comentário e ignora comentários', () => {
    expect(dashLines("// comentário — livre\n * doc – livre\nconst a = 'texto — proibido';\nconst b = 'ok';")).toEqual([3]);
  });

  it('backend/src/assistant e backend/src/whatsapp não têm — nem – fora de comentários', () => {
    const found = ['assistant', 'whatsapp'].flatMap((root) => tsFiles(join(SRC, root)))
      .flatMap((file) => dashLines(readFileSync(file, 'utf8')).map((line) => `${relative(SRC, file).replaceAll('\\', '/')}:${line}`));
    expect(found).toEqual([]);
  });
});

describe('checagem das avaliações ao vivo', () => {
  const outputs = [JSON.stringify({ clientes: [{ nome: 'Ateliê Sol — Centro' }] })];

  it('acusa travessão escrito pelo modelo', () => {
    expect(dashOutsideToolData('Achei o cliente — quer lançar?', outputs)).toBe(true);
  });
  it('aceita o travessão que veio num dado da ferramenta', () => {
    expect(dashOutsideToolData('Achei o cliente Ateliê Sol — Centro. Quer lançar?', outputs)).toBe(false);
  });
  it('texto sem travessão passa', () => {
    expect(dashOutsideToolData('Achei o cliente. Quer lançar?', [])).toBe(false);
  });
  it('lê as saídas de ferramenta da entrada enviada ao modelo', () => {
    expect(toolOutputsOf([{ role: 'user', content: 'oi' }, { type: 'function_call_output', call_id: 'x', output: '{"a":1}' }])).toEqual(['{"a":1}']);
  });
});

describe('prompt (Spec seção 6)', () => {
  const RULE = '- Nunca use travessão (— ou –). Use vírgula, dois-pontos, parênteses ou ponto. Nomes e dados que vierem das ferramentas são reproduzidos como estão.';

  it('só a regra de pontuação cita os caracteres, com resposta escrita e com botões', () => {
    for (const confirmation of ['TEXT', 'BUTTONS'] as const) {
      const text = buildInstructions({ companies: [{ label: 'Empresa A', today: '2026-12-08' }, { label: 'Empresa B', today: '2026-12-08' }], focus: 'Empresa A', canWrite: true, pendingSummaries: [], confirmation });
      expect(text.split('\n').filter((line) => DASH.test(line))).toEqual([RULE]);
    }
    const readOnly = buildInstructions({ companies: [{ label: 'Empresa A', today: '2026-12-08' }], focus: 'Empresa A', canWrite: false, pendingSummaries: [] });
    expect(readOnly.split('\n').filter((line) => DASH.test(line))).toEqual([RULE]);
  });

  it('as três regras foram reescritas sem travessão', () => {
    const text = buildInstructions({ companies: [{ label: 'Empresa A', today: '2026-12-08' }], focus: 'Empresa A', canWrite: true, pendingSummaries: [], confirmation: 'TEXT' });
    expect(text).toContain('respondendo ao resumo logo depois dele ("sim", "pode", "não", "corrige"...). O sistema trata essas respostas, nunca você.');
    expect(text).toContain('CPF/CNPJ, telefone e e-mail são opcionais: peça só se o usuário quiser informar.');
    expect(text).toContain('use a data de hoje (o resumo mostra a data para ele conferir).');
  });

  it('NERO_PROMPT_VERSION foi atualizada', () => {
    expect(NERO_PROMPT_VERSION).not.toBe('2026-12-08.1');
    expect(NERO_PROMPT_VERSION).toMatch(/^\d{4}-\d{2}-\d{2}\.\d+$/);
  });
});
