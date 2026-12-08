---
id: propostas
titulo: Como criar propostas comerciais
rota: propostas
palavras-chave: [proposta, propostas, orçamento, oferta, aceite, recusa, enviar proposta, pdf, criar pedido, duplicar, excluir proposta]
---
## O que é
A **Proposta comercial** reúne os serviços, as quantidades, os preços e os descontos que você apresenta ao cliente. Ela nasce de uma negociação do CRM ou de um cliente cadastrado. Depois de aceitar a proposta, você pode criar um pedido em rascunho no **Portal de Serviços**. Você encontra a tela em **CRM › Propostas**, no menu da esquerda.

Uma proposta nasce **Enviada** e passa a **Aceita** (ou **Recusada**). A confirmação do pedido muda a proposta **Aceita** para **Convertida**. Propostas antigas podem aparecer como **Rascunho**.

## Passo a passo
1. No menu da esquerda, abra **CRM** e clique em **Propostas**.
2. Clique em **Nova proposta** e abra a aba **Lead** ou **Clientes**. Clique no campo de busca para abrir a lista e digite para filtrar, se precisar. Na aba **Lead**, cada opção mostra também a negociação vinculada. Atalhos: em **Clientes**, o botão de criar proposta na linha do cliente, ou **Criar proposta** dentro de uma negociação do CRM. Criar a partir de um cliente exige **Gerenciar propostas** e **Cadastrar leads**.
3. Em "Construir proposta", confira o contato em **Destinatário**. Se o lead ainda não é cliente, escolha **Novo cadastro** ou **Cliente existente**. Com **Novo cadastro**, o cadastro de cliente desse lead é criado ao criar a proposta.
4. Em **Buscar serviço**, marque os serviços que deseja incluir. Em **Oferta**, ajuste a **Quantidade** de cada linha. A permissão **Alterar preço e desconto em propostas** libera a edição do **Preço unitário** e do **Desconto** (em **R$** ou **%**). Ao incluir um serviço sem preço de catálogo, você pode preencher esses valores. Para cadastrar um serviço ali mesmo, use **Novo serviço**.
5. Clique em **Criar proposta**. A proposta é criada e o PDF é baixado na hora para você compartilhar com o cliente. Para baixar de novo, abra a proposta e clique em **PDF**.
6. Quando o cliente responder, abra a proposta e clique em **Proposta aceita** ou **Proposta recusada** (o motivo da recusa é opcional).
7. Com a proposta aceita, clique em **Criar pedido**. O pedido nasce como **rascunho** no **Portal de Serviços**, e a proposta mostra **Continuar pedido**.
8. Clique em **Confirmar pedido** no Portal de Serviços. A proposta passa a **Convertida** e mostra **Abrir pedido**. Com a **Automação dos status do CRM** ligada em **Configurações**, a negociação passa a **Ganho**.

Se o rascunho do pedido for descartado, a proposta continua **Aceita** e pode gerar outro pedido. Se o pedido confirmado for cancelado, a proposta volta a **Aceita**. Com a **Automação dos status do CRM** ligada, a negociação volta para **Qualificado** se o ganho veio da confirmação de um pedido de proposta e nenhum outro pedido de proposta da mesma negociação continuar confirmado. Um **Ganho** marcado manualmente não muda.

Depois de criada, a proposta não pode ser editada. Para mudar valores ou serviços, na lista **Ofertas** clique no menu **⋮** à direita da proposta e escolha **Duplicar proposta**. A cópia abre como rascunho para você ajustar e clicar em **Criar proposta**. No mesmo menu, **Excluir proposta** tira a proposta da lista e mantém o histórico da negociação. A opção fica desativada quando há um pedido vinculado ou quando a proposta está **Convertida**. A aba **Histórico** mostra todos os eventos. Na lista **Ofertas**, use **Filtrar propostas** por situação e período.

## Problemas comuns
- "Selecione entre 1 e 100 serviços.": marque pelo menos um serviço em **Buscar serviço**.
- "O desconto percentual não pode superar 100%." ou "O desconto em reais não pode superar o valor bruto do item.": corrija o desconto.
- Uma proposta criada não pode ser editada. Para renegociar, use **Duplicar proposta** no menu **⋮** da lista.
- "Esta proposta tem um pedido vinculado e não pode ser excluída." aparece se a proposta tem um pedido ativo no **Portal de Serviços**. Uma proposta **Convertida** também fica bloqueada e mostra "Proposta convertida em pedido não pode ser excluída."
- "Proposta deve ter valor total positivo": a proposta precisa ter valor total maior que zero para ser criada.
- O botão **Criar pedido** só aparece com a proposta aceita e sem pedido vinculado.
