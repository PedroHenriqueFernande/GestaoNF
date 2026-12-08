---
id: configuracoes
titulo: Como ajustar as configurações da empresa
rota: configuracoes
palavras-chave: [configurações, automação, cancelar nota, cancelar venda, estorno, XML, contador, CRM]
---
## O que é
A tela **Configurações** fica na engrenagem ao lado do seu perfil, no canto inferior esquerdo. Cada opção vale para a empresa escolhida no filtro.

- **Cancelar nota cancela venda**: quando a SEFIN confirmar o cancelamento da última NFS-e ativa de um pedido, o pedido é cancelado e os recebimentos dele são estornados com o motivo "NFS-e (número) cancelada". Vale para homologação e produção.
- **Envio automático de XML ao contador**: todo mês, entre os dias 1 e 5, a partir das 6h, os XMLs das NFS-e de produção autorizadas no mês anterior são enviados ao e-mail da contabilidade. Mês sem notas não gera envio.
- **Automação dos status do CRM**: agendar uma reunião leva a negociação Novo lead, Em contato, Perdido ou Desqualificado para Qualificado. Confirmar o pedido de uma proposta leva a negociação para Ganho. Se esse pedido for cancelado, a negociação volta para Qualificado quando o ganho foi automático.

## Quem pode alterar
- **Cancelar nota cancela venda**: quem tem as permissões **Cancelar NFS-e**, **Excluir venda** e **Cancelar baixa**.
- **Envio automático de XML ao contador**: quem tem a permissão **Envio de XML ao contador**.
- **Automação dos status do CRM**: quem tem as permissões **Configurar Agenda** e **Configurar Propostas**.

Quem não tem permissão vê a opção desabilitada.
