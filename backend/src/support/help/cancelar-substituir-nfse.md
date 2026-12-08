---
id: cancelar-substituir-nfse
titulo: Como cancelar ou substituir uma NFS-e
rota: portal_servicos
palavras-chave: [cancelar nota, cancelamento, substituir nota, substituição, emitir substituta, desistir da substituição, nfse autorizada, nota errada, corrigir nota]
---
## O que é
Depois que uma NFS-e é autorizada, você pode **cancelar** a nota ou **substituí-la** por outra corrigida. As ações ficam no menu **⋯** do pedido no **Portal de Serviços**. Cancelar exige a permissão **Cancelar NFS-e**, e substituir exige **Corrigir NFS-e (substituição)**. O cancelamento e a substituição usam sempre o ambiente em que a nota foi emitida (Homologação ou Produção).

- **Cancelar**: a nota é cancelada no ambiente nacional e **não pode ser desfeita**. Se a opção **Cancelar nota cancela venda** estiver ligada em **Configurações**, quando a última nota ativa do pedido for cancelada o pedido também é cancelado e os recebimentos dele são estornados. Com a opção desligada, a venda continua confirmada e o financeiro não muda. Depois do cancelamento, você pode emitir outra nota, se precisar.
- **Substituir**: a venda fica editável para você corrigir o que for preciso e emitir uma nota substituta. A nota atual só deixa de valer quando a nova for autorizada. Para MEI e ME/EPP, a competência, o tomador e o valor do serviço não podem mudar. Se o erro estiver em um deles, cancele a nota e emita outra.

## Passo a passo
Para cancelar:
1. No **Portal de Serviços**, abra o menu **⋯** do pedido e clique em **Cancelar NFS-e**.
2. Escolha o **Motivo** (**Erro na emissão**, **Serviço não prestado** ou **Outros**).
3. Escreva a **Justificativa**, com no mínimo 15 e no máximo 255 caracteres.
4. Clique em **Confirmar cancelamento**. Enquanto o cancelamento estiver em andamento, o botão do pedido mostra **Processando…** e o menu **⋯** oferece apenas **Baixar XML da NFS-e**.

Para substituir:
1. No menu **⋯** do pedido, clique em **Substituir NFS-e**.
2. Escolha o **Motivo** da substituição. Para "Correção de dados da nota (outros)", a **Justificativa** é obrigatória (15 a 255 caracteres). Nos demais motivos, ela é opcional.
3. Clique em **Abrir substituição**.
4. No menu **⋯**, clique em **Editar**, corrija a venda e salve. Se o erro estiver nos cadastros, corrija-os.
5. Na linha do pedido, clique em **Emitir substituta**. Quando a substituta for autorizada, o botão volta a ser **Visualizar nota** e mostra a nova nota.
6. Para desistir antes de emitir a substituta, abra o menu **⋯** e clique em **Desistir da substituição**.

## Problemas comuns
- O menu não mostra **Cancelar NFS-e** ou **Substituir NFS-e**: seu usuário precisa da permissão correspondente, e a nota precisa estar autorizada, sem cancelamento ou emissão em andamento no pedido. A substituição só está disponível quando a venda tem exatamente uma nota ativa. Nos outros casos, cancele e emita de novo.
- **Substituir NFS-e** sumiu do menu e o botão do pedido mostra "Nota travada, aguarde.": a empresa tem outra nota ou outro cancelamento em processamento. O cancelamento não fica bloqueado por isso, só a substituição. Aguarde.
- "O prazo definido pelo município para cancelar esta nota terminou. Solicite a análise fiscal do cancelamento no Portal Nacional da NFS-e.": o cancelamento precisa ser pedido diretamente no Portal Nacional da NFS-e.
- "O prazo definido pelo município para substituir esta nota terminou. Solicite a análise fiscal do cancelamento no Portal Nacional da NFS-e.": a substituição não é mais aceita. Peça a análise do cancelamento no Portal Nacional.
- Cancelamento recusado: quem pediu o cancelamento vê uma janela com o motivo, e todos veem "Cancelamento recusado: …" abaixo do botão do pedido. A nota continua válida. Confira o motivo e a justificativa e tente novamente, ou procure o suporte. O texto some quando um cancelamento for registrado.
- A justificativa não é aceita: ela precisa ter pelo menos 15 caracteres. O contador mostra quantos você já digitou.
