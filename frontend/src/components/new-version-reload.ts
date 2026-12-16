/**
 * Cada tela é um arquivo com o hash do conteúdo no nome. Uma aba aberta antes de um deploy
 * continua pedindo os nomes antigos, que o deploy novo não serve mais (404). Quando o Vite
 * avisa que uma tela não carregou (`vite:preloadError`), a página recarrega uma vez e passa
 * a usar a versão nova. A trava em sessionStorage impede um laço de recargas quando a falha
 * é outra (rede fora, servidor fora): aí a tela de erro da rota oferece a recarga manual.
 */
const STORAGE_KEY = 'gestaonf:new-version-reload-at';
const RETRY_WINDOW_MS = 10_000;

let reloading = false;

/** A tela de erro da rota mostra "Atualizando..." em vez do erro enquanto a recarga acontece. */
export function isReloadingForNewVersion() { return reloading; }

function reloadOnce() {
  try {
    const last = Number(sessionStorage.getItem(STORAGE_KEY) ?? 0);
    if (Date.now() - last < RETRY_WINDOW_MS) return;
    sessionStorage.setItem(STORAGE_KEY, String(Date.now()));
  } catch { return; /* Sem sessionStorage não há trava contra laço: fica a recarga manual. */ }
  reloading = true;
  window.location.reload();
}

export function installNewVersionReload() {
  window.addEventListener('vite:preloadError', reloadOnce);
}
