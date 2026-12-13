import { defineConfig } from 'vitest/config';

// Os testes de integração criam e apagam bancos temporários; com a suíte em paralelo o DROP DATABASE passa de 10 s.
// Pelo mesmo motivo, testes de integração antigos (nfse-*, nero-*) passam de 5 s sob carga. 30 s evita o falso
// vermelho sem esconder travamento: um teste preso ainda falha. Testes com timeout próprio mantêm o seu.
//
// Cada createTestDatabase abre até 18 conexões e o Postgres local tem max_connections = 100 (cerca de 7 ocupadas por outro processo):
// com 11 workers, a suíte estoura com `53300 too many clients already` de forma intermitente. Cinco workers cabem com folga.
//
// DATABASE_POOL_MAX: os módulos Nest dos testes que abrem o próprio DatabaseService usam 4 conexões (o padrão de produção é 10), para a suíte não esgotar as 100.
export default defineConfig({ test: { hookTimeout: 60_000, testTimeout: 30_000, maxWorkers: 5, globalSetup: ['./tests/rls/global-setup.ts'], env: { DATABASE_POOL_MAX: '4' } } });
