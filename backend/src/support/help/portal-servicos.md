---
id: portal-servicos
titulo: Como lançar um pedido de serviços
rota: portal_servicos
palavras-chave: [venda, pedido, portal de serviços, lançamento, rascunho, parcelas, recebimento, os, desconto]
---
## O que é
O **Portal de Serviços** é onde você registra cada serviço vendido e acompanha os valores recebidos. Cada lançamento é um pedido com o cliente, os serviços, as formas de pagamento (os recebimentos) e, se quiser, o número da OS. É do pedido confirmado que sai a NFS-e. Você encontra a tela no menu da esquerda, em **Portal de Serviços**.

## Passo a passo
1. Clique em **Nova venda** no alto do menu da esquerda, ou abra o **Portal de Serviços** e clique em **Nova venda de serviço**.
2. Em **Dados do lançamento**, confira a **Empresa**, escolha o **Cliente** (busque pelo nome ou use o botão de novo cliente) e a data da venda. O **Número da OS** é opcional.
3. Se quiser aplicar sugestões de imposto, escolha a **Regra de tributação**. É opcional.
4. Em **Serviços vendidos**, busque e escolha o serviço, informe a **Quantidade**, o **Valor unitário** e, se houver, o **Desconto** (em R$ ou em %). Clique em **Salvar serviço** para incluir o item. Repita para cada serviço.
5. Em **Formas de pagamento**, escolha a forma (PIX, Dinheiro, Cartão de crédito, Cartão de débito, Boleto, Transferência ou Outra) e o valor. Na **Situação**, marque **Pendente** (e informe o **Vencimento**) ou **Já recebida** (e informe **Recebido em**). Para dividir em parcelas, use **Adicionar forma de pagamento**. A soma dos recebimentos precisa ser igual ao total dos serviços.
6. Se precisar, escreva as **Observações da venda**.
7. A venda é salva automaticamente como **rascunho** assim que você escolher o cliente e salvar pelo menos um serviço. O indicador ao lado dos botões mostra "Salvando…", "Salvo às HH:MM" ou o que falta corrigir. Quando estiver tudo pronto, clique em **Confirmar pedido**. Só então o pedido entra no **Financeiro**.

Para acompanhar, use as abas **Todos**, **Confirmados**, **Rascunhos** e **Excluídas** e o campo de busca (pedido, OS ou cliente). Clique em um pedido para abrir. O rascunho salva suas alterações sozinho e pode ficar incompleto, por exemplo sem data ou formas de pagamento, ou com uma soma de pagamentos diferente do total. Quantidade, valor unitário e valor do recebimento precisam ser maiores que zero para o rascunho salvar. **Confirmar pedido** confere os dados e lista as pendências com um atalho para cada campo.

Use **Voltar** para sair. O que foi salvo continua no rascunho. Se alguma alteração ficar sem salvar, o sistema avisa antes de sair. **Descartar rascunho** apaga o rascunho e os anexos de vez. O número do pedido não é reutilizado.

Para consultar baixas e estornos, abra o menu **⋯** do pedido confirmado e clique em **Ir para o financeiro**. A lista abre com **Nº do pedido** preenchido no filtro. Abra o recebimento para consultar o **Histórico de baixas**. Para registrar um valor recebido, use **Baixar** na linha do recebimento.

Para excluir um pedido confirmado, use o menu **⋯** e clique em **Excluir**. O sistema pede o motivo e mantém o pedido no histórico como **Excluída**. Recebimentos ou NFS-e ativos impedem a exclusão.

O que aparece depende das suas permissões. Rascunhos são alterados por quem tem **Criar vendas**. Descartar o próprio rascunho exige **Criar vendas**. Descartar o rascunho de outra pessoa exige **Excluir venda**. Para editar um pedido confirmado, escolha **Editar** no menu **⋯**. A opção exige **Editar venda**. **Excluir** (só pedido confirmado) exige **Excluir venda**. Sem **Alterar preço e desconto**, você pode preencher esses valores ao adicionar um serviço sem preço no catálogo. Para mudar só a data de lançamento ou o vencimento, abra o recebimento no **Financeiro** e clique em **Salvar datas** depois de editar, ou peça ao Nero pelo WhatsApp. Essa opção exige **Alterar data e vencimento**. Veja o tópico "Permissões e acesso".

## Problemas comuns
- Se aparecer "Não salvo: corrija …", clique em **Ir para o campo**. O salvamento volta quando você corrige o valor.
- "Escolha o cliente para salvar o rascunho" aparece quando já há dados preenchidos. O rascunho só nasce com o cliente e um serviço.
- Se **Confirmar pedido** listar pendências, clique em cada item para ir ao campo. A soma das formas de pagamento precisa ser igual ao total dos serviços.
- Se aparecer "Não salvo: sem conexão com o sistema.", clique em **Tentar novamente**. O que você preencheu continua na tela.
- Se aparecer "Este rascunho foi alterado em outra aba ou por outra pessoa", clique em **Recarregar** para ver a versão atual. O que você mudou depois do último salvamento é descartado.
- Uma NFS-e autorizada bloqueia a edição e a exclusão da venda. Abrir uma substituição libera **Editar** para quem tem a permissão **Editar venda**. A edição volta a ficar bloqueada durante a emissão da substituta e após sua autorização. A exclusão continua bloqueada enquanto houver uma nota ativa ou uma solicitação fiscal em andamento. Veja o artigo "Como cancelar ou substituir uma NFS-e".
- Não encontro o cliente ou o serviço: cadastre antes em **Cadastros › Clientes** ou **Cadastros › Serviços**.
