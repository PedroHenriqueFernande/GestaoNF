---
id: emitir-nfse
titulo: Como emitir uma NFS-e
rota: portal_servicos
palavras-chave: [nota, nfse, nfs-e, emitir, emissão, nota fiscal, nota real, produção, homologação, prévia, nota travada, rejeição, tipo de emissão]
---
## O que é
A NFS-e é emitida a partir de um pedido confirmado no **Portal de Serviços**, pelo emissor nacional (SEFIN Nacional). O ambiente da nota segue o **Tipo de emissão** da empresa, em **Cadastros › Empresa**:
- **Homologação**: notas de teste, sem validade jurídica. O PDF sai com a tarja "NFS-e SEM VALIDADE JURÍDICA".
- **Produção**: notas reais, com validade jurídica.

Trocar o Tipo de emissão vale para as próximas emissões. Uma nota já emitida continua no ambiente em que foi emitida, e o cancelamento e a substituição dela também.

## Antes de emitir
- **Certificado digital** A1 ativo da empresa, cadastrado em **Cadastros › Empresa** (veja o artigo sobre certificado digital).
- **Dados fiscais da empresa** completos: CNPJ válido, município com código IBGE e a **Opção pelo Simples Nacional** (MEI ou ME/EPP).
- Para ME/EPP, a **Alíquota do Simples Nacional (tributos aproximados)** preenchida em **Cadastros › Empresa**.
- Uma **série da NFS-e** ativa do mesmo ambiente do Tipo de emissão, em **Fiscal › Séries e numeração**. Para a nota real, se o CNPJ já emitiu NFS-e por outro sistema, configure o **Próximo número da DPS** depois do último número usado.
- O serviço vendido precisa ter o **Código de tributação nacional (cTribNac)** preenchido em **Cadastros › Serviços**.
- Para notas com competência a partir de 01/01/2027: a empresa ME/EPP com **Ambos pelo Simples Nacional** em **Como apura os novos impostos (IBS e CBS)**, e o serviço com **Código NBS** e **Classificação do IBS/CBS** na aba **Fiscal** (o sistema preenche sozinho quando a tabela oficial tem uma única opção).
- O cliente (tomador) deve ter o cadastro completo, com documento e endereço quando a nota exigir. A partir de 2027, a maioria das notas exige o endereço completo do cliente.
- A regra em **Fiscal › Controle de tributação** é opcional: ela só sugere os percentuais de impostos na venda.

## Passo a passo
1. Abra o **Portal de Serviços** e localize o pedido na lista **Lançamentos**.
2. Se o pedido estiver como **Rascunho**, abra-o e clique em **Confirmar pedido**. A nota só é emitida de pedido confirmado.
3. Se quiser conferir antes, clique em **Prévia NFS-e**, na coluna **Ações** do pedido. A prévia abre em uma nova guia, não envia nada ao governo e não consome numeração.
4. Clique em **Emitir NFS-e**, na mesma linha. No celular, o botão fica no cartão do pedido. É preciso ter a permissão **Emitir NFS-e**.
5. O botão mostra **Emitindo…** enquanto a nota é processada. Se ela for autorizada, aparece o aviso "NFS-e do pedido #… autorizada.". Se for recusada, abre uma janela com o motivo, em qualquer tela em que você estiver (ou na próxima vez que entrar no sistema), e o pedido passa a mostrar "Não autorizada: …" abaixo do botão.
6. Depois de autorizada, o botão passa a se chamar **Visualizar nota** e abre o PDF da nota em uma nova guia. Para baixar o XML, use o menu **⋯** do pedido e clique em **Baixar XML da NFS-e**.

## Problemas comuns
- "Nota travada, aguarde.": a empresa tem outra nota ou outro cancelamento em processamento. O botão volta a funcionar sozinho quando esse processamento termina. Nenhuma ação é necessária.
- A emissão foi recusada antes do envio: o aviso lista todas as pendências de uma vez (empresa, cliente, serviço ou série). Corrija o que for indicado e clique em **Emitir NFS-e** de novo.
- "Informe a Alíquota do Simples Nacional (tributos aproximados) no cadastro da empresa, em Cadastros › Empresa. Ela é diferente da alíquota do ISS.": a empresa é ME/EPP e a alíquota está vazia. Preencha o campo em **Cadastros › Empresa** (ele aparece com a opção ME/EPP) e clique em **Emitir NFS-e** de novo.
- "Série não encontrada": cadastre ou ative, em **Fiscal › Séries e numeração**, uma série do mesmo ambiente do **Tipo de emissão** da empresa.
- "Essa numeração já está preenchida, busque a sequência correta para emitir a nota": esse número de DPS já foi usado, normalmente por outro sistema. Em **Fiscal › Séries e numeração**, aumente o **Próximo número da DPS** e emita de novo.
- Nota não autorizada: quem pediu a emissão vê o motivo numa janela, e todos veem "Não autorizada: …" abaixo do botão do pedido. Depois de fechada em **Entendi**, a janela não volta. Corrija o que for indicado e clique em **Emitir NFS-e** de novo. Cada tentativa usa um número novo. O texto do pedido some quando a nota é autorizada.
- "Emissão de nota real indisponível no momento. Contate o suporte.": a emissão em produção está temporariamente desligada. Fale com o suporte. Nada foi emitido.
- "Notas com competência a partir de 01/01/2027 ainda não podem ser emitidas: o GestãoNF está se adequando ao IBS/CBS do Simples Nacional.": a emissão de notas com competência a partir de 01/01/2027 está temporariamente indisponível no GestãoNF. Nada foi emitido. Notas com competência até 31/12/2026 continuam sendo emitidas normalmente. Fale com o suporte.
- "Não foi possível conectar à SEFIN Nacional. Nada foi emitido. Tente novamente em alguns minutos.": falha de comunicação com o emissor nacional. Tente novamente mais tarde.
- "A SEFIN Nacional recusou o certificado da empresa. Nada foi emitido. Confira se o certificado A1 é o e-CNPJ da empresa e está válido.": cadastre um certificado A1 válido da própria empresa em **Cadastros › Empresa**.
- "Informe como a empresa apura o IBS e a CBS em Cadastros › Empresa. Notas com competência a partir de 01/01/2027 precisam dessa informação.": a empresa é ME/EPP e o campo **Como apura os novos impostos (IBS e CBS)** está vazio. Em **Cadastros › Empresa**, escolha **Ambos pelo Simples Nacional** e salve.
- "O GestãoNF emite notas apenas para empresas que recolhem o IBS e a CBS pelo Simples Nacional (no DAS). Revise a apuração do IBS e da CBS em Cadastros › Empresa.": a empresa está cadastrada com outra forma de apuração, que o GestãoNF ainda não atende. Confirme com seu contador. Se a empresa recolhe os dois pelo Simples Nacional, corrija o campo em **Cadastros › Empresa**.
- "Informe o código indicador da operação e a classificação do IBS/CBS de … na aba Fiscal do serviço.": o serviço ainda não tem a classificação do IBS/CBS. Em **Cadastros › Serviços**, abra o serviço, vá à aba **Fiscal**, escolha o **Código indicador da operação** e a **Classificação do IBS/CBS** e salve. Depois, **salve a venda de novo** no Portal de Serviços, porque o pedido guarda uma cópia do serviço, e emita.
- "O código indicador da operação … de … não é aceito nesta versão do GestãoNF." ou "A classificação do IBS/CBS … de … não é aceita nesta versão do GestãoNF.": o código escolhido no serviço não é atendido hoje. Na aba **Fiscal** do serviço, escolha outra opção da lista, salve o serviço, salve a venda de novo e emita.
- "Informe o código NBS de … na aba Fiscal do serviço. Ele é obrigatório nas notas com IBS/CBS.": preencha o **Código NBS** (9 dígitos) na aba **Fiscal** do serviço, salve o serviço e a venda e emita.
- "A combinação do código indicador da operação com a classificação do IBS/CBS de … não consta na tabela oficial de correlação. Confira com o seu contador antes de emitir.": é só um aviso, não impede a emissão. Confirme com seu contador se a combinação escolhida está correta.
- "Para esta nota, a SEFIN exige o endereço completo do cliente. Preencha logradouro, número, bairro, CEP e município no cadastro do cliente.": abra o cliente em **Cadastros › Clientes**, complete o endereço e salve. Depois emita de novo.
- "… está na categoria do Anexo IV do Simples Nacional, que o GestãoNF ainda não atende.": o serviço usa a categoria da atividade 13 ou 14 (Anexo IV). Esse enquadramento ainda não é atendido. Fale com o suporte.
- Nas notas com competência a partir de 2027, a SEFIN informa na nota valores de IBS e CBS calculados pela tabela oficial. Para o **MEI**, esses valores não são somados ao valor da nota nem cobrados por ela: o MEI continua recolhendo pelo DAS. Dúvidas sobre o aproveitamento pelo cliente devem ser tratadas com o contador.
- O pedido já tem uma nota de homologação e você quer a nota real: cancele a nota de homologação (veja o artigo sobre cancelar ou substituir), aguarde o cancelamento terminar, confira se o **Tipo de emissão** está como **Produção** e clique em **Emitir NFS-e**.
- O botão **Emitir NFS-e** não aparece: seu usuário não tem a permissão **Emitir NFS-e**, ou o pedido não está confirmado.
