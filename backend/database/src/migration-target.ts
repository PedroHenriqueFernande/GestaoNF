import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

/** Hosts em que operações de dono rodam sem confirmação: Docker local e a rede do compose (Spec RLS 00, R29). */
const LOCAL_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', 'postgres']);

/** Confirmação de alvo remoto: `<host>/<banco>` exatos da URL do dono, só no ambiente de um comando deliberado. */
export const REMOTE_TARGET_VARIABLE = 'GESTAONF_CONFIRM_REMOTE_DB';

const hostOf = (url: URL) => url.hostname.replace(/^\[|\]$/g, '').toLowerCase();

/**
 * O parser WHATWG e o postgres.js discordam de URL com vários `@` ou `,` na autoridade: o primeiro lê o host depois do último `@`,
 * o segundo trata `a,b@c` como lista de hosts e tenta o primeiro. Aceita só URL com exatamente um host, sem expor credenciais.
 */
function parseDatabaseUrl(url: string): URL {
  const authority = /^[a-z][a-z0-9+.-]*:\/\/([^/?#]*)/i.exec(url)?.[1];
  if (authority === undefined || authority.includes(',') || authority.split('@').length > 2) {
    throw new Error('URL de banco recusada: precisa de exatamente um host, sem vírgula nem "@" extra na autoridade');
  }
  return new URL(url);
}

/** `host/banco`, sem credenciais nem porta (seguro para mensagens). */
export function databaseTarget(url: string): string {
  const parsed = parseDatabaseUrl(url);
  return `${hostOf(parsed)}${decodeURIComponent(parsed.pathname)}`;
}

export function isLocalDatabase(url: string): boolean {
  return LOCAL_HOSTS.has(hostOf(parseDatabaseUrl(url)));
}

/**
 * O drizzle-kit carrega o `.env` do diretório atual antes do `drizzle.config.ts`: uma confirmação de alvo remoto escrita ali
 * chegaria como se fosse do ambiente do comando (R29). Recusa o arquivo que define a variável, sem imprimir o conteúdo.
 */
export function assertNoRemoteConfirmationFile(directory: string): void {
  const file = join(directory, '.env');
  if (!existsSync(file)) return;
  if (new RegExp(`^\\s*(export\\s+)?${REMOTE_TARGET_VARIABLE}\\s*=`, 'm').test(readFileSync(file, 'utf8'))) {
    throw new Error(`${REMOTE_TARGET_VARIABLE} não pode vir de arquivo: remova a linha do .env em ${directory} e defina a variável só no ambiente do comando.`);
  }
}

/** Bootstrap e drizzle-kit: alvo local passa; remoto só com a confirmação igual a `host/banco`. Leia a confirmação antes do `.env`. */
export function assertOwnerTarget(url: string, operation: string, confirmation: string | undefined): void {
  if (isLocalDatabase(url)) return;
  const target = databaseTarget(url);
  if (confirmation === target) return;
  throw new Error(`${operation} recusado: ${target} não é um banco local. Para aplicar de propósito, defina ${REMOTE_TARGET_VARIABLE}=${target} só no ambiente deste comando.`);
}

/** Testes criam e apagam bancos: nunca rodam fora do banco local, nem com confirmação. */
export function assertLocalTestTarget(url: string): void {
  if (!isLocalDatabase(url)) throw new Error(`Testes de banco só rodam em banco local; alvo recusado: ${databaseTarget(url)}`);
}
