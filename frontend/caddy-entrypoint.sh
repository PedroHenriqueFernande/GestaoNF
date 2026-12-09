#!/bin/sh
# Valida o ambiente antes de subir o Caddy. API_ORIGIN e STORAGE_ORIGIN entram no texto da CSP:
# só origens simples (esquema, host e porta) são aceitas, para nada se infiltrar no cabeçalho.
set -eu

fail() {
  echo "caddy-entrypoint: $1" >&2
  exit 1
}

check_origin() {
  name="$1"
  value="$2"
  case "$value" in
    http://*|https://*) ;;
    *) fail "$name deve começar com http:// ou https://." ;;
  esac
  case "$value" in
    *[!A-Za-z0-9.:/-]*) fail "$name aceita só a origem (esquema, host e porta), sem espaços, aspas, ';' ou ','." ;;
  esac
  case "${value#*://}" in
    ''|*/*) fail "$name deve ter host e não pode ter caminho nem barra no final." ;;
  esac
}

[ -n "${API_ORIGIN:-}" ] || fail "API_ORIGIN é obrigatório (origem da API, usada na CSP)."
check_origin API_ORIGIN "$API_ORIGIN"

if [ -n "${STORAGE_ORIGIN:-}" ]; then
  check_origin STORAGE_ORIGIN "$STORAGE_ORIGIN"
fi

case "${WEB_HSTS:-false}" in
  true|false) ;;
  *) fail "WEB_HSTS deve ser true ou false." ;;
esac

case "${WEB_SITE_ADDRESS:-}" in
  *[!A-Za-z0-9.:/,_-]*) fail "WEB_SITE_ADDRESS aceita só endereços do Caddy sem espaços, aspas ou chaves (ex.: :3001 ou app.seudominio.com.br)." ;;
esac

exec "$@"
