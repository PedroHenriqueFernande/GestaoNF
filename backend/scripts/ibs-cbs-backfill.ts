import { config } from 'dotenv';
import { fileURLToPath } from 'node:url';
import postgres from 'postgres';
import { backfillIbsCbs } from '../src/services/ibs-cbs-backfill.js';

config({ path: fileURLToPath(new URL('../../.env', import.meta.url)), quiet: true });
const url = process.env.SYSTEM_DATABASE_URL;
if (!url) throw new Error('SYSTEM_DATABASE_URL não definida (papel gestaonf_system)');
const apply = process.argv.includes('--apply');
const client = postgres(url, { max: 1, onnotice: () => {} });
try {
  const { host, pathname } = new URL(url); // nunca imprime usuário nem senha
  console.log(`Destino: ${host}${pathname}`);
  console.log(`Modo: ${apply ? 'gravação' : 'simulação (use --apply para gravar)'}`);
  const result = await backfillIbsCbs(client, { apply });
  console.log(`Serviços ${apply ? 'preenchidos' : 'que seriam preenchidos'} como AUTO: ${result.filled}. Pendentes de escolha: ${result.pending}.`);
  for (const company of result.byCompany) console.log(`empresa ${company.companyId}: preenchidos ${company.filled}, pendentes ${company.pending}`);
} catch (error) {
  // Só nome e código do erro: detail e parâmetros podem conter dados.
  const { name, code } = error as { name?: string; code?: string };
  console.error(`Não foi possível executar o preenchimento do IBS/CBS (${name ?? 'erro'}${code ? `, código ${code}` : ''}).`);
  process.exitCode = 1;
}
finally { await client.end(); }
