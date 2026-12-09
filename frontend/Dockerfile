FROM node:24-alpine AS deps
WORKDIR /app
COPY package.json package-lock.json ./
COPY backend/package.json backend/package.json
COPY backend/database/package.json backend/database/package.json
COPY frontend/package.json frontend/package.json
COPY packages/permissions/package.json packages/permissions/package.json
RUN npm ci --workspace frontend --workspace packages/permissions --include-workspace-root=false
COPY packages/permissions packages/permissions
COPY shared/finance shared/finance
COPY frontend frontend
WORKDIR /app/frontend

# Desenvolvimento: Vite em modo dev (comportamento anterior). Use WEB_BUILD_TARGET=dev no Compose.
FROM deps AS dev
EXPOSE 3001
CMD ["npm", "run", "dev"]

# Build de produção: a URL da API é embutida no bundle e é obrigatória.
FROM deps AS build
ARG VITE_API_URL
RUN test -n "$VITE_API_URL" || { echo "VITE_API_URL é obrigatório no build de produção (--build-arg VITE_API_URL=https://api.seudominio.com.br)." >&2; exit 1; }
RUN VITE_API_URL="$VITE_API_URL" npm run build

# Produção: arquivos estáticos no Caddy, com CSP e cabeçalhos de segurança.
FROM caddy:2-alpine AS production
COPY frontend/Caddyfile /etc/caddy/Caddyfile
COPY frontend/caddy-entrypoint.sh /usr/local/bin/caddy-entrypoint.sh
RUN chmod 0755 /usr/local/bin/caddy-entrypoint.sh \
  && caddy validate --config /etc/caddy/Caddyfile --adapter caddyfile
COPY --from=build /app/frontend/dist /srv
EXPOSE 3001
ENTRYPOINT ["/usr/local/bin/caddy-entrypoint.sh"]
CMD ["caddy", "run", "--config", "/etc/caddy/Caddyfile", "--adapter", "caddyfile"]
