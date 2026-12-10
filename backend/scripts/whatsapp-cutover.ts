import 'reflect-metadata';
import { config } from 'dotenv';
import { parseArgs } from 'node:util';
import { drizzle } from 'drizzle-orm/postgres-js';
import postgres from 'postgres';
import * as schema from '@gestaonf/database/schema';
import { CutoverError, WhatsAppConnectionService } from '../src/whatsapp/whatsapp-connection.service.js';
import { parseWhatsAppProvider, WhatsAppConfigError, whatsappEnvironment, type WhatsAppProvider } from '../src/whatsapp/whatsapp-config.js';

/**
 * Corte explícito do transporte do WhatsApp (Nero). Roteiro: pare API e worker, rode `status`, rode `activate ... --apply`,
 * ajuste WHATSAPP_PROVIDER nos dois processos e suba-os de novo. Não chama nenhum provedor.
 *
 *   status
 *   activate --provider WAHA|META|OFF --expected-current WAHA|META|OFF --environment DEVELOPMENT|PRODUCTION --apply
 *            [--legacy-connection-id <UUID> ...]
 *
 * O ambiente é o de NODE_ENV (`production` = PRODUCTION); `activate` exige `--environment` igual a ele, e `status` o imprime.
 * O alvo é sempre o SYSTEM_DATABASE_URL do ambiente do operador (o .env do projeto não é carregado). `--env-file` carrega
 * explicitamente outro arquivo de variáveis, inclusive o SYSTEM_DATABASE_URL e as credenciais do provedor de destino.
 */
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function fail(message: string, code = 1): never {
  console.error(message);
  process.exit(code);
}

function provider(name: string, value: string | undefined): WhatsAppProvider {
  if (value === undefined) fail(`Informe ${name} (WAHA, META ou OFF)`, 2);
  try { return parseWhatsAppProvider(value); } catch { return fail(`${name} inválido: use WAHA, META ou OFF`, 2); }
}

/** Mostra só o destino, nunca as credenciais. */
function describeTarget(url: string) {
  try {
    const parsed = new URL(url);
    return `${parsed.hostname}:${parsed.port || '5432'}${parsed.pathname}`;
  } catch { return fail('SYSTEM_DATABASE_URL inválida', 2); }
}

/** Classe e código (SQLSTATE ou errno) da falha e da sua causa, nunca a mensagem, que pode conter dados ou URL. */
function describeFailure(error: unknown) {
  const part = (value: unknown) => {
    if (!(value instanceof Error)) return 'erro desconhecido';
    const code = (value as { code?: unknown }).code;
    return `${value.name}${typeof code === 'string' && /^[0-9A-Za-z_]{1,32}$/.test(code) ? ` ${code}` : ''}`;
  };
  const cause = error instanceof Error ? error.cause : undefined;
  return cause === undefined ? part(error) : `${part(error)} <- ${part(cause)}`;
}

async function main() {
  const { positionals, values } = parseArgs({
    allowPositionals: true,
    options: {
      provider: { type: 'string' }, 'expected-current': { type: 'string' }, 'legacy-connection-id': { type: 'string', multiple: true }, environment: { type: 'string' },
      apply: { type: 'boolean', default: false }, 'env-file': { type: 'string' },
    },
  });
  const command = positionals[0];
  if (command !== 'status' && command !== 'activate') fail('Uso: whatsapp-cutover.ts status | activate --provider X --expected-current Y --apply', 2);
  if (values['env-file']) config({ path: values['env-file'], quiet: true });
  const url = process.env.SYSTEM_DATABASE_URL?.trim();
  if (!url) fail('SYSTEM_DATABASE_URL não informada: o alvo do corte precisa ser explícito no ambiente do operador', 2);
  console.log(`Alvo: ${describeTarget(url)}`);
  const legacy = values['legacy-connection-id'] ?? [];
  if (legacy.some((id) => !UUID.test(id))) fail('--legacy-connection-id deve ser um UUID', 2);
  const environment = whatsappEnvironment();
  console.log(`Ambiente: ${environment}`);

  const client = postgres(url, { max: 1, onnotice: () => {} });
  try {
    const service = new WhatsAppConnectionService({ db: drizzle(client, { schema }) });
    if (command === 'status') {
      const status = await service.cutoverStatus(environment);
      console.log(JSON.stringify(status, null, 2));
      for (const item of status.legacy) console.log(`Pendência sem geração: --legacy-connection-id ${item.connectionId} (${item.provider})`);
      return;
    }
    const target = provider('--provider', values.provider);
    const expectedCurrent = provider('--expected-current', values['expected-current']);
    if (values.environment !== environment) fail(`--environment deve ser informado e igual ao ambiente efetivo (${environment})`, 2);
    if (!values.apply) fail('O corte altera o banco: repita o comando com --apply depois de conferir o status e parar API e worker', 2);
    const result = await service.activate({ target, expectedCurrent, legacyConnectionIds: legacy });
    console.log(JSON.stringify(result, null, 2));
    console.log(`Concluído. Defina WHATSAPP_PROVIDER=${target} em API e worker antes de reiniciá-los.`);
  } finally {
    await client.end();
  }
}

main().catch((error) => {
  if (error instanceof CutoverError || error instanceof WhatsAppConfigError) fail(`Corte recusado: ${error.message}`);
  console.error(`Falha inesperada no corte (${describeFailure(error)}); nada foi confirmado além do que a transação registrou.`);
  process.exitCode = 1;
});
