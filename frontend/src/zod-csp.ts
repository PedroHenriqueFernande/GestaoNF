import { z } from 'zod';

// A CSP de produção (script-src 'self') proíbe eval. Sem jitless, o zod testa `new Function`
// ao criar schemas de objeto, e o navegador reporta a sonda como violação de CSP.
// Este módulo precisa ser o primeiro import de main.tsx: a sonda roda na criação do schema.
z.config({ jitless: true });
