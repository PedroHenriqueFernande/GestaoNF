import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { assertLocalTestTarget, assertNoRemoteConfirmationFile, assertOwnerTarget, databaseTarget, REMOTE_TARGET_VARIABLE } from '@gestaonf/database/migration-target';

const BACKEND = fileURLToPath(new URL('../../', import.meta.url));
const REMOTE = 'postgresql://dono:segredo@ep-exemplo.sa-east-1.aws.neon.tech/neondb?sslmode=require';
const TARGET = 'ep-exemplo.sa-east-1.aws.neon.tech/neondb';

function sourceFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    if (name === 'node_modules' || name === 'drizzle') return [];
    const path = join(dir, name);
    return statSync(path).isDirectory() ? sourceFiles(path) : /\.(ts|mts|js|mjs)$/.test(name) ? [path] : [];
  });
}

describe('R29: trava de ambiente', () => {
  it('aceita os hosts locais e a rede do compose', () => {
    for (const host of ['127.0.0.1:5173', 'localhost:5432', '[::1]:5432', 'postgres:5432']) {
      expect(() => assertOwnerTarget(`postgresql://u:p@${host}/gestaonf`, 'teste', undefined)).not.toThrow();
    }
  });
  it('recusa remoto sem confirmação ou com confirmação de outro alvo, sem expor credenciais', () => {
    for (const confirmation of [undefined, '', 'ep-outro.neon.tech/neondb', 'ep-exemplo.sa-east-1.aws.neon.tech/outro']) {
      expect(() => assertOwnerTarget(REMOTE, 'db:migrate', confirmation)).toThrow(REMOTE_TARGET_VARIABLE);
    }
    try { assertOwnerTarget(REMOTE, 'db:migrate', undefined); } catch (error) { expect(String(error)).not.toContain('segredo'); }
  });
  it('aceita o remoto só com host/banco exatos', () => {
    expect(databaseTarget(REMOTE)).toBe(TARGET);
    expect(() => assertOwnerTarget(REMOTE, 'db:migrate', TARGET)).not.toThrow();
  });
  it('testes nunca aceitam alvo remoto', () => {
    expect(() => assertLocalTestTarget(REMOTE)).toThrow('banco local');
  });
  it('recusa URL que o postgres.js leria como outro host (vários hosts ou "@" extra), sem expor credenciais', () => {
    // O parser WHATWG vê 127.0.0.1; o postgres.js separa no primeiro "@" e tenta primeiro o host remoto da lista.
    const ambiguous = ['postgresql://u:p@ep-remoto.neon.tech,x@127.0.0.1:5173/db', 'postgresql://u:p@ep-remoto.neon.tech@127.0.0.1:5173/db', 'postgresql://127.0.0.1,ep-remoto.neon.tech:5173/db'];
    for (const url of ambiguous) {
      for (const run of [() => assertOwnerTarget(url, 'db:migrate', undefined), () => assertLocalTestTarget(url), () => databaseTarget(url)]) {
        expect(run).toThrow('exatamente um host');
        try { run(); } catch (error) { expect(String(error)).not.toMatch(/p@|:p\b|ep-remoto/); }
      }
    }
  });
  it('uma URL com senha contendo "@" percent-codificado continua válida', () => {
    expect(databaseTarget('postgresql://u:s%40nha@127.0.0.1:5173/db')).toBe('127.0.0.1/db');
  });
  it('a confirmação é lida antes de carregar o .env', () => {
    for (const file of ['database/drizzle.config.ts', 'scripts/db-bootstrap-roles.ts']) {
      const source = readFileSync(join(BACKEND, file), 'utf8');
      const read = source.indexOf('REMOTE_TARGET_VARIABLE]');
      expect(read, file).toBeGreaterThan(-1);
      expect(read, file).toBeLessThan(source.indexOf('config({'));
    }
  });
});

describe('R29: a confirmação de alvo remoto não vem de arquivo', () => {
  it('não existe .env em backend/database (o drizzle-kit o carregaria antes do config)', () => {
    expect(existsSync(join(BACKEND, 'database', '.env'))).toBe(false);
  });
  it('recusa um .env do diretório que defina a confirmação, sem imprimir o conteúdo', () => {
    const dir = mkdtempSync(join(tmpdir(), 'gestaonf-guard-'));
    try {
      expect(() => assertNoRemoteConfirmationFile(dir)).not.toThrow(); // sem arquivo
      writeFileSync(join(dir, '.env'), 'OUTRA=1\nCONFIRMA=segredo-na-linha\n');
      expect(() => assertNoRemoteConfirmationFile(dir)).not.toThrow(); // arquivo sem a variável
      writeFileSync(join(dir, '.env'), `OUTRA=1\nexport ${REMOTE_TARGET_VARIABLE}=ep-x.neon.tech/neondb\n`);
      expect(() => assertNoRemoteConfirmationFile(dir)).toThrow(REMOTE_TARGET_VARIABLE);
      try { assertNoRemoteConfirmationFile(dir); } catch (error) { expect(String(error)).not.toContain('ep-x.neon.tech'); }
      writeFileSync(join(dir, '.env'), `  ${REMOTE_TARGET_VARIABLE} = ep-x.neon.tech/neondb\n`);
      expect(() => assertNoRemoteConfirmationFile(dir)).toThrow(REMOTE_TARGET_VARIABLE);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
  it('o drizzle.config.ts chama a checagem antes de ler a confirmação e de carregar o .env', () => {
    const source = readFileSync(join(BACKEND, 'database/drizzle.config.ts'), 'utf8');
    const check = source.indexOf('assertNoRemoteConfirmationFile(process.cwd())');
    expect(check).toBeGreaterThan(-1);
    expect(check).toBeLessThan(source.indexOf('REMOTE_TARGET_VARIABLE]'));
    expect(check).toBeLessThan(source.indexOf('config({'));
  });
});

describe('R30: nenhum código lê as variáveis de produção', () => {
  it('PROD_ não aparece em backend/src, backend/scripts e backend/database', () => {
    const offenders = ['src', 'scripts', 'database'].flatMap((dir) => sourceFiles(join(BACKEND, dir)))
      .filter((file) => readFileSync(file, 'utf8').includes('PROD_'));
    expect(offenders).toEqual([]);
  });
});
