---
id: fator-r
titulo: Como usar a calculadora do Fator R
rota: fiscal_tributacao
palavras-chave: [fator r, anexo v, anexo iii, folha, pró-labore, simples, calculadora, alíquota efetiva, rbt12]
---
## O que é
O **Fator R** decide em qual anexo do Simples Nacional ficam alguns serviços da categoria "Serviços sujeitos ao Fator R": é a **folha** dos últimos 12 meses dividida pela **receita bruta** do mesmo período. Com **28% ou mais**, os serviços são tributados pelo **Anexo III**; abaixo disso, pelo **Anexo V**.

A calculadora fica em **Fiscal › Fator R**, uma aba ao lado de **Controle de tributação**. Ela é manual: você digita a receita e a folha, e o GestãoNF não lê suas notas nem grava nada sozinho. Está disponível para quem tem a permissão **Controle de tributação**.

## Passo a passo
1. No menu da esquerda, abra **Fiscal**, clique em **Controle de tributação** e, na linha de abas, em **Fator R**. Confira a empresa selecionada.
2. Em **Meses de atividade nos últimos 12 meses**, deixe 12. Se a empresa tem menos de 12 meses de atividade, escolha quantos meses ela tem.
3. Em **Receita bruta no período (R$)**, digite a receita do período, por exemplo 300.000,00.
4. Em **Folha no período (R$)**, digite o total da folha do mesmo período: salários, pró-labore, FGTS e a contribuição patronal (CPP). Se não houve folha, digite 0,00.
5. Clique em **Calcular**. O resultado mostra o **Fator R**, o **Anexo**, a **Faixa** e a **Alíquota efetiva**.
6. Se o Fator R estiver entre 26% e 30%, a tela avisa que ele está perto de 28%: pequenas mudanças na folha ou na receita trocam o anexo.

Com menos de 12 meses, a calculadora anualiza a receita (média mensal vezes 12) para achar a faixa. O Fator R em si usa a folha e a receita do próprio período.

## Gravar o resultado na empresa
Para empresas **ME/EPP**, a tela oferece dois botões, cada um com uma janela de confirmação. Nada é gravado sem você clicar em **Confirmar**:
- **Gravar Anexo X como anexo atual dos serviços do Fator R da empresa**: preenche o campo informativo do cadastro da empresa. Ele não vai na nota.
- **Use X% na Alíquota do Simples do controle tributário** (só para ME/EPP): a calculadora mostra o percentual do resultado, mas não grava nada. Copie o valor para o campo **Alíquota do Simples (tributos aproximados)** da regra, em **Fiscal › Controle de tributação**.

Esses botões só aparecem para quem tem a permissão **Alterar dados da empresa**. Sem ela, a tela mostra "Você não tem permissão para realizar essa ação.". Para MEI, eles não aparecem.

## Problemas comuns
- "Informe a receita para calcular.": a receita precisa ser maior que zero.
- "Acima de R$ 3,6 milhões o ISS sai do Simples e a tabela muda em 2027. Confira com o seu contador.": a receita anualizada passou do limite do Simples. A calculadora mostra o Fator R e o anexo, mas não calcula a alíquota nem oferece gravá-la.
- Não vejo a aba **Fator R**: seu usuário precisa da permissão **Controle de tributação**.
- Dúvida sobre o que entra na folha ou sobre o resultado: a calculadora é uma ajuda e usa as faixas do Anexo III e do Anexo V da Lei Complementar 123. Confirme sempre com seu contador antes de usar o resultado.
