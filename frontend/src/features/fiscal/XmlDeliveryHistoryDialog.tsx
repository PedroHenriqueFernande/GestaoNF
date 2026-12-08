import { useQuery } from '@tanstack/react-query';
import { AlertCircle } from 'lucide-react';
import { api, type XmlDeliveryStatus } from '../../api/client';
import { RegistrationDialog } from '../../components/RegistrationDialog';

const STATUS_LABEL: Record<XmlDeliveryStatus, string> = { QUEUED: 'Na fila', SENT: 'Enviado', FAILED: 'Falhou', EMPTY: 'Sem notas' };
const FAILURE_LABEL: Record<string, string> = {
  TOO_LARGE: 'Arquivo acima de 10 MB', RECIPIENT_NOT_ALLOWED: 'Destinatário não permitido no envio de teste',
  RECIPIENT_SUPPRESSED: 'E-mail da contabilidade rejeitado', SENDER_UNAVAILABLE: 'Titular sem acesso à empresa',
};
const dateTime = new Intl.DateTimeFormat('pt-BR', { dateStyle: 'short', timeStyle: 'short' });

/** Os 12 envios mais recentes (Spec RN14). A consulta só existe com o modal aberto. */
export function XmlDeliveryHistoryDialog({ companyId, onClose }: { companyId: string; onClose: () => void }) {
  const history = useQuery({ queryKey: ['xml-deliveries', companyId], queryFn: () => api.xmlDeliveries(companyId) });
  return <RegistrationDialog eyebrow="HISTÓRICO DE ENVIOS" title="Envios de XML ao contador" panelClassName="xml-dialog xml-dialog--history"
    initialFocus=".drawer__header .icon-button" onClose={onClose}>
    {() => <div className="xml-dialog__body" aria-live="polite">
      {history.isPending && <p>Carregando histórico...</p>}
      {history.isError && <p className="fiscal-alert fiscal-alert--error" role="alert"><AlertCircle size={17} />Não foi possível carregar o histórico. <button type="button" onClick={() => history.refetch()}>Tentar novamente</button></p>}
      {history.isSuccess && history.data.items.length === 0 && <p>Nenhum envio até agora.</p>}
      {history.isSuccess && history.data.items.length > 0 && <div className="xml-history__scroll"><table className="xml-history">
        <caption className="sr-only">Últimos 12 envios de XML ao contador</caption>
        <thead><tr><th scope="col">Data</th><th scope="col">Mês</th><th scope="col">Destinatário</th><th scope="col">Origem</th><th scope="col">Status</th></tr></thead>
        <tbody>{history.data.items.map(item => <tr key={item.id}>
          <td>{dateTime.format(new Date(item.createdAt))}</td>
          <td>{item.period.slice(5)}/{item.period.slice(0, 4)}</td>
          <td>{item.recipientMasked}</td>
          <td>{item.trigger === 'AUTOMATIC' ? 'Automático' : 'Manual'}</td>
          <td><span className={`xml-status xml-status--${item.status.toLowerCase()}`}>{STATUS_LABEL[item.status]}</span>
            {item.failureCode && <small className="xml-status__detail">{FAILURE_LABEL[item.failureCode] ?? item.failureCode}</small>}</td>
        </tr>)}</tbody>
      </table></div>}
    </div>}
  </RegistrationDialog>;
}
