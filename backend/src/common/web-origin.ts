/**
 * Regra única de WEB_ORIGIN válido (convites e links públicos): https, ou http em localhost/127.0.0.1 fora de produção;
 * sem usuário e senha. Sem a variável, vale o frontend local (mesmo padrão de `common/origins.ts`).
 */
export function webOrigin(env: NodeJS.ProcessEnv = process.env): URL | null {
  let base: URL;
  try {
    base = new URL(env.WEB_ORIGIN ?? 'http://localhost:3001');
  } catch {
    return null;
  }
  const localHttp = base.protocol === 'http:' && env.NODE_ENV !== 'production' && ['localhost', '127.0.0.1'].includes(base.hostname);
  if ((base.protocol !== 'https:' && !localHttp) || base.username || base.password) return null;
  return base;
}

/** Link público do formulário (rota `/f/:slug` do frontend, `frontend/src/main.tsx:102`). Null com WEB_ORIGIN inválido. */
export function publicFormLink(slug: string): string | null {
  const base = webOrigin();
  return base ? new URL(`/f/${encodeURIComponent(slug)}`, base).href : null;
}
