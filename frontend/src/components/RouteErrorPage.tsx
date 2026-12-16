import { useEffect } from 'react';
import { useRouteError } from 'react-router';
import { RefreshCw } from 'lucide-react';
import { Brand } from './Brand';
import { isReloadingForNewVersion } from './new-version-reload';

/** Erro de qualquer rota (inclusive tela que não carregou): substitui a tela padrão do React Router. */
export function RouteErrorPage() {
  const error = useRouteError();
  useEffect(() => { console.error(error); }, [error]);
  if (isReloadingForNewVersion()) {
    return <div className="startup" role="status"><Brand /><div className="loading-line" /><p>Atualizando para a versão mais recente...</p></div>;
  }
  return <div className="startup" role="alert">
    <Brand />
    <p>Não foi possível abrir esta tela. Recarregue a página para tentar de novo.</p>
    <button type="button" className="button button--primary" onClick={() => window.location.reload()}><RefreshCw size={16} /> Recarregar a página</button>
  </div>;
}
