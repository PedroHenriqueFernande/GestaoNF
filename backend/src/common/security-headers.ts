import type { FastifyInstance, FastifyRequest } from 'fastify';

export type SecurityHeadersOptions = { production: boolean; apiOrigin?: string };

/** Spec Endurecimento E1.3. A API só serve JSON: nada pode ser carregado nem enquadrado. */
export const API_CSP = "default-src 'none'; frame-ancestors 'none'";
export const API_HSTS = 'max-age=31536000';

export function securityHeadersOptions(env: NodeJS.ProcessEnv = process.env): SecurityHeadersOptions {
  return { production: env.NODE_ENV === 'production', apiOrigin: env.API_ORIGIN };
}

/** Cabeçalhos fixos de toda resposta da API. Também usados pelas rejeições do roteador, que escrevem direto no ServerResponse. */
export function baseSecurityHeaders(options: SecurityHeadersOptions): Record<string, string> {
  const headers: Record<string, string> = {
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
    'Content-Security-Policy': API_CSP,
  };
  if (options.production && options.apiOrigin?.startsWith('https://') === true) headers['Strict-Transport-Security'] = API_HSTS;
  return headers;
}

/** Rota registrada quando houve casamento; sem rota (404), o caminho decodificado. Decodificação inválida não derruba a resposta. */
function requestPath(request: FastifyRequest): string {
  const registered = request.routeOptions?.url;
  if (registered) return registered;
  const raw = request.url.split('?')[0];
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw;
  }
}

const isDocsPath = (path: string) => path === '/docs' || path.startsWith('/docs/') || path === '/docs-json';

/** Registrar antes de `app.init()`/`listen()`. `onSend` também cobre erros e 404. */
export function registerSecurityHeaders(fastify: FastifyInstance, options: SecurityHeadersOptions) {
  const base = baseSecurityHeaders(options);
  fastify.addHook('onSend', async (request, reply, payload) => {
    const path = requestPath(request);
    for (const [name, value] of Object.entries(base)) {
      // A interface do Swagger (só fora de produção) precisa carregar scripts e estilos próprios.
      if (name === 'Content-Security-Policy' && !options.production && isDocsPath(path)) continue;
      reply.header(name, value);
    }
    if (path.startsWith('/auth/') && !reply.hasHeader('cache-control')) reply.header('Cache-Control', 'no-store');
    return payload;
  });
}
