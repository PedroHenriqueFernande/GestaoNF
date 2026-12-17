---
id: servicos
titulo: Como cadastrar serviços
rota: servicos
palavras-chave: [serviço, serviços, catálogo, ctribnac, código de tributação nacional, nbs, código municipal, valor do serviço, ibs, cbs, classificação, aba fiscal]
---
## O que é
O cadastro de **Serviços** é o catálogo do que você vende. Os serviços são escolhidos nos pedidos do **Portal de Serviços** e nas propostas. Para emitir NFS-e, o serviço precisa ter a classificação fiscal preenchida, principalmente o **Código de tributação nacional (cTribNac)**. Você encontra a tela em **Cadastros › Serviços**.

## Passo a passo
1. No menu da esquerda, abra **Cadastros** e clique em **Serviços**.
2. Clique em **Novo**. O formulário "Novo serviço" abre ao lado.
3. O formulário tem duas abas: **Serviço** e **Fiscal**. Na aba **Serviço**, escolha a **Empresa** (só aparece quando você tem mais de uma) e preencha o **Nome do serviço** (obrigatório). Se quiser, preencha também o **Código interno**, o **Valor do serviço** e a **Descrição**. O valor é só uma sugestão, pois o total da NFS-e é definido no pedido.
4. Na aba **Fiscal**, informe o **Código de tributação nacional** com 6 dígitos, sem pontuação, e o **Código NBS** com 9 dígitos, que é obrigatório nas notas a partir de 2027.
5. Ainda na aba **Fiscal**, preencha o **Código municipal** (3 dígitos), que vale para a cidade da empresa e só pode ser usado depois que a empresa tem o CEP cadastrado. Se tiver dúvida sobre a **Categoria da atividade no Simples Nacional**, confirme com seu contador. A categoria **Serviços tributados pelo Anexo IV (sem construção civil)** atende, por exemplo, advocacia (item 17.14), vigilância e limpeza, e é a única em que a venda pode ter retenção de INSS. A categoria **Construção civil - Anexo IV (não atendido)** não é atendida pelo GestãoNF: ela aparece desabilitada e só continua marcada em serviços que já a tinham. Com a categoria **Serviços sujeitos ao Fator R - Anexo III ou V**, o formulário mostra o anexo atual do Fator R da empresa. Para empresa MEI, o código municipal e a categoria não aparecem.
6. Ao fim da aba **Fiscal**, confira o grupo **IBS/CBS**, descrito logo abaixo.
7. Clique em **Cadastrar serviço**. Para alterar um serviço já cadastrado, use o botão de editar e clique em **Salvar alterações**.

Para achar um serviço, digite o nome, o código interno ou o cTribNac no campo de busca e clique na lupa. Use as abas **Ativos** e **Inativos** para alternar. Serviços sem código nacional aparecem com a classificação **Pendente**.

## Classificação do IBS/CBS
No grupo **IBS/CBS** da aba **Fiscal** ficam o **Código indicador da operação** e a **Classificação do IBS/CBS**. Eles são exigidos nas notas com competência a partir de 01/01/2027, e os dois vão sempre juntos.
- Depois de informar o cTribNac e a NBS, o sistema consulta a tabela oficial. Se houver uma única combinação, os dois campos já vêm preenchidos e aparece "Preenchido automaticamente pela tabela oficial.". Se houver várias, escolha primeiro o código indicador da operação e depois a classificação, que mostra só as opções daquela operação.
- O **CST** aparece abaixo dos campos e é calculado pela classificação (os 3 primeiros dígitos). Você não precisa preenchê-lo.
- Se você trocar o cTribNac ou a NBS de um serviço preenchido automaticamente, o sistema recalcula. Quando restarem várias opções, a classificação fica pendente e a aba **Fiscal** avisa. Uma classificação que você escolheu à mão não é trocada sozinha. Se você limpar os dois campos e o código de tributação nacional e o NBS tiverem uma única combinação na tabela oficial, o sistema preenche de novo automaticamente ao salvar.
- "(fora da tabela oficial)" ao lado de um código significa que ele está salvo no serviço, mas não consta nas opções para esse cTribNac e essa NBS. Escolha outra opção da lista.
- Serviços já cadastrados sem classificação mostram o aviso "Classificação do IBS/CBS pendente" na aba **Fiscal**. Complete antes de emitir notas de 2027.

## Problemas comuns
- "Informe os 6 dígitos do código.": o código nacional precisa ter exatamente 6 números.
- "Informe os 9 dígitos da NBS.": a NBS é opcional, mas, se preenchida, precisa ter 9 números.
- "Informe o código indicador da operação e a classificação do IBS/CBS juntos.": preencha os dois campos ou deixe os dois vazios.
- "Não há opção de IBS/CBS atendida pelo GestãoNF para este código e esta NBS.": revise o cTribNac e a NBS ou fale com o suporte.
- O campo **Código municipal** aparece desabilitado com "Informe o CEP da empresa para usar.": cadastre o CEP da empresa em **Cadastros › Empresa**.
- A categoria **Construção civil - Anexo IV (não atendido)** está desabilitada: o GestãoNF não emite notas de construção civil do Anexo IV. Se o serviço não é de construção civil, escolha **Serviços tributados pelo Anexo IV (sem construção civil)**. Confirme a categoria com seu contador.
- Vigilância e limpeza: o serviço emite quando o local da prestação é o município da empresa; prestação em outro município continua barrada. A limpeza e conservação (07.10) emite com competência até 31/12/2026 e fica barrada a partir de 01/01/2027.
- A emissão da nota reclama do serviço: confira, na aba **Fiscal**, se o código de tributação nacional está preenchido e se há código municipal para a cidade da empresa.
