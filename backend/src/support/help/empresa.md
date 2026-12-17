---
id: empresa
titulo: Como cadastrar os dados da empresa
rota: empresa
palavras-chave: [empresa, cadastro da empresa, cnpj, prestadora, município, ibge, simples nacional, mei, inscrição municipal, dados fiscais]
---
## O que é
O cadastro da **Empresa** guarda os dados de quem emite as notas: identificação, endereço e dados fiscais. É o primeiro passo para usar o sistema, porque clientes, serviços e vendas são independentes por empresa. Os dados fiscais e o município são usados na NFS-e. Alterar o cadastro está disponível para quem tem a permissão **Alterar dados da empresa**; quem só tem **Acessar cadastro da empresa** consulta. Você encontra a tela em **Cadastros › Empresa**, no menu da esquerda. O título da página é **Empresas**.

## Passo a passo
1. No menu da esquerda, abra **Cadastros** e clique em **Empresa**.
2. Clique em **Novo** para cadastrar uma empresa. Se já tem empresa, clique nela na lista **Empresas cadastradas** para abrir o cadastro.
3. Em **Identificação**, preencha o **Nome fantasia** (é o nome exibido no sistema; para pessoa física, use o nome profissional), o **Tipo de prestadora** (**Pessoa física** ou **Pessoa jurídica**), a **Razão social** (ou **Nome civil**), o **CNPJ** (ou **CPF**), o **E-mail** e o **Telefone / WhatsApp**.
4. Em **Endereço**, informe o **CEP**, o **Logradouro**, o **Número**, o **Bairro**, a **Cidade**, a **UF** e o **Código IBGE do município** (7 dígitos). O município é indispensável para a NFS-e.
5. Em **Dados fiscais**, informe a **Inscrição municipal** (quando houver), o **CNAE principal** e a **Opção pelo Simples Nacional** (**Não optante**, **MEI**, **ME/EPP** ou **Optante pendente**). Para ME/EPP, informe também o **Regime de apuração no Simples**. Confirme o enquadramento com seu contador. Se a empresa é **ME/EPP**, preencha a **Alíquota do Simples Nacional (tributos aproximados)**. Ela aparece na nota por exigência da Lei 12.741/2012 e não é a alíquota do ISS. Confirme com seu contador se ele usa a alíquota nominal ou a efetiva do último PGDAS-D. O MEI não preenche esse campo. Para ME/EPP, escolha também o **Anexo atual dos serviços do Fator R** (**Não informado**, **Anexo III** ou **Anexo V**). É um dado só de consulta: ele não vai na nota e não aparece para MEI. Para conferir qual é o anexo, use a calculadora do Fator R em **Fiscal › Fator R** (veja o artigo sobre a calculadora). Para ME/EPP, escolha também em **Como apura os novos impostos (IBS e CBS)** a opção **Ambos pelo Simples Nacional**, que é a única atendida hoje: ela é exigida nas notas com competência a partir de 01/01/2027. Se a empresa já estiver salva com outra apuração, a opção aparece marcada como "(não atendido)" e não pode ser escolhida de novo.
6. Clique em **Cadastrar empresa**. Para uma empresa já existente, o botão é **Salvar alterações**.
7. Depois de salvar, volte ao cadastro para enviar o certificado digital A1 na seção **Certificado digital** (veja o artigo sobre certificado digital).

Preencher o cadastro não habilita a emissão sozinho: as exigências fiscais são conferidas na hora de emitir a nota.

## Problemas comuns
- "Não foi possível salvar a empresa.": leia a mensagem exibida abaixo do formulário e corrija o campo indicado.
- O CNPJ não pode ser alterado: com certificado ativo, o campo fica bloqueado. Desative o certificado primeiro.
- A emissão reclama de dados da empresa: confira CNPJ válido, código IBGE do município e a opção pelo Simples Nacional (MEI ou ME/EPP).
- A emissão pede para informar como a empresa apura o IBS e a CBS, ou diz que a apuração não é atendida: ajuste o campo **Como apura os novos impostos (IBS e CBS)** (só ME/EPP) para **Ambos pelo Simples Nacional**, se for o seu caso, e confirme com seu contador.
- Não sei qual anexo informar nos serviços do Fator R: calcule em **Fiscal › Fator R** e confirme com seu contador. Quem tem a permissão **Alterar dados da empresa** pode gravar o resultado por lá, sempre com uma confirmação.
- A emissão pede a Alíquota do Simples Nacional: preencha o campo no cadastro da empresa (só aparece para ME/EPP).
- Não consigo editar nada: aparece "Você tem acesso de consulta." Alterar os dados da empresa exige a permissão **Alterar dados da empresa**. Fale com o responsável pela conta.
- Os demais itens do menu aparecem bloqueados: cadastre a primeira empresa para liberá-los.
