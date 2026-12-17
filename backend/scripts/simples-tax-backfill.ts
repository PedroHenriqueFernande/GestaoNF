import { config } from 'dotenv';
import { fileURLToPath } from 'node:url';
import postgres from 'postgres';
import { backfillSimplesTax } from '../src/services/simples-tax-backfill.js';

config({ path: fileURLToPath(new URL('../../.env', import.meta.url)), quiet: true });
const apply = process.argv.includes('--apply');
const cutoffArg = process.argv.find(arg => arg.startsWith('--items-before='))?.slice('--items-before='.length) ?? '';
const itemsBefore = new Date(cutoffArg);
// O corte decide quais itens recebem a reserva legada: sem ele (ou inválido) não há o que simular nem gravar.
if (!cutoffArg || Number.isNaN(itemsBefore.getTime())) {
  console.error('Informe --items-before=<data e hora ISO 8601>, por exemplo --items-before=2026-12-17T12:00:00Z. Itens criados a partir dessa hora não recebem a reserva legada.');
  process.exitCode = 1;
} else {
  const url = process.env.SYSTEM_DATABASE_URL;
  if (!url) throw new Error('SYSTEM_DATABASE_URL não definida (papel gestaonf_system)');
  const client = postgres(url, { max: 1, onnotice: () => {} });
  try {
    const { host, pathname } = new URL(url); // nunca imprime usuário nem senha
    console.log(`Destino: ${host}${pathname}`);
    console.log(`Modo: ${apply ? 'gravação' : 'simulação (use --apply para gravar)'}`);
    console.log(`Corte dos itens: ${itemsBefore.toISOString()}`);
    const result = await backfillSimplesTax(client, { apply, itemsBefore });
    console.log(`Revisões ${apply ? 'preenchidas' : 'que seriam preenchidas'}: ${result.revisionsFilled}. Controles "Padrão" ${apply ? 'criados' : 'que seriam criados'}: ${result.profilesCreated}. Itens ${apply ? 'marcados' : 'que seriam marcados'}: ${result.itemsMarked}.`);
    for (const company of result.byCompany) console.log(`empresa ${company.companyId}: revisões ${company.revisionsFilled}, controles ${company.profilesCreated}, itens ${company.itemsMarked}`);
  } catch (error) {
    // Só nome e código do erro: detail e parâmetros podem conter dados.
    const { name, code } = error as { name?: string; code?: string };
    console.error(`Não foi possível executar o preenchimento da alíquota do Simples (${name ?? 'erro'}${code ? `, código ${code}` : ''}).`);
    process.exitCode = 1;
  } finally { await client.end(); }
}
