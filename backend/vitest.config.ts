import { defineConfig } from 'vitest/config';

// Os testes de integração criam e apagam bancos temporários; com a suíte em paralelo o DROP DATABASE passa de 10 s.
// Pelo mesmo motivo, testes de integração antigos (nfse-*, nero-*) passam de 5 s sob carga. 30 s evita o falso
// vermelho sem esconder travamento: um teste preso ainda falha. Testes com timeout próprio mantêm o seu.
export default defineConfig({ test: { hookTimeout: 60_000, testTimeout: 30_000, globalSetup: ['./tests/rls/global-setup.ts'] } });
