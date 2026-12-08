# Como ERPs/sistemas financeiros de PME tratam o "total aproximado de tributos" (Lei 12.741/2012; grupo totTrib / pTotTribSN) na NFS-e nacional, para MEI e ME/EPP do Simples Nacional

Pesquisa feita em 08/12/2026. Cobertura desigual: Nibo, vhsys, Monde e Omie têm artigos de ajuda públicos; Conta Azul, Bling, Tiny/Olist e Asaas não tiveram artigo localizado sobre o campo (o Bling retornou HTTP 403 ao acesso automatizado). Contabilizei, Cora, Inter Empresas, QuickBooks, Granatum e MarketUp não foram pesquisados a fundo por limite de chamadas.

## 1. Nome do campo, local na interface, nível (empresa x serviço) e separação MEI x ME/EPP

### Takeaway
Quem documenta publicamente coloca o percentual do Simples **num único campo de configuração**, não por nota: no **perfil de serviço** (Nibo), nos **parâmetros de NFS-e da empresa** (vhsys) ou nas **configurações de nota fiscal** (Monde). Os rótulos variam: "Alíquota do Simples Nacional", "Percentual total de tributos do Simples Nacional", "Alíquota efetiva do Simples Nacional". A opção só aparece quando a empresa é optante do Simples e emite pelo Portal Nacional. A Omie segue o modelo antigo da tabela IBPT, que gera os percentuais federal, estadual e municipal a partir do Código NBS.

### Cited Findings
- **Nibo**: caminho "Configurações → NFS-e" → criar ou editar um **perfil de serviço** → "Detalhes da emissão" → seção **"Tributos aproximados"** → escolher a opção da alíquota do Simples Nacional → preencher o campo **"Alíquota do Simples Nacional"** → salvar o perfil. Artigo de 06/08/2026. — [Nibo Ajuda](https://ajuda.nibo.com.br/pt-BR/articles/16239453-como-informar-a-aliquota-do-simples-nacional-no-perfil-de-servico)
- **Nibo, condições de exibição**: a opção só aparece se a empresa "Emite NFS-e pelo Portal Nacional utilizando certificado digital" e tem **"Optante pelo Simples"** habilitado nas configurações de NFS-e. Fora dessas condições, o perfil mostra só os campos detalhados federal/estadual/municipal. Ou seja, o campo é **por perfil de serviço**. — [Nibo Ajuda](https://ajuda.nibo.com.br/pt-BR/articles/16239453-como-informar-a-aliquota-do-simples-nacional-no-perfil-de-servico)
- **vhsys**: caminho "Configurações > Parâmetros do sistema > Serviço > Nota fiscal de Serviço", seção **"NFSe Nacional"**. Campo **"Percentual total de tributos do Simples Nacional"**, mapeado para a tag pTotTribSN. O campo "Optante Simples Nacional" fica na aba "Gerais". Fica no **nível da empresa, em parâmetros**. Publicado em 05/11/2026 e revisado em 08/12/2026. — [vhsys Ajuda](https://ajuda.vhsys.com.br/categorias/servicos/nota-fiscal-de-servico-nacional)
- **vhsys, ME/EPP**: o artigo cita o campo "Valor aproximado dos tributos" com três opções: valores monetários manuais por nota, percentuais configurados nos parâmetros ou a alíquota do Simples. A seção de MEI lista opções de retenção de ISS e PIS/COFINS em vez desse campo. — [vhsys Ajuda](https://ajuda.vhsys.com.br/categorias/servicos/nota-fiscal-de-servico-nacional)
- **Monde** (ERP de turismo para PME): caminho "Ferramentas > Configurações > Notas Fiscais > Nota Fiscal Eletrônica", campo **"Alíquota efetiva do Simples Nacional"**. Fica no **nível da empresa**. Artigo de 08/10/2026. — [Monde Ajuda](https://ajuda.monde.com.br/pt-BR/articles/16023703-como-configurar-a-aliquota-efetiva-do-simples-nacional-na-emissao-de-nfs-e)
- **Omie**: para que os "Tributos aproximados" apareçam nas notas, é preciso configurar a **"Tabela IBPT"** no módulo Serviços e NFS-e (barra lateral direita). A importação é feita pelo campo **"Token de Integração com o IBPT"** ou pelo CSV ("Arraste aqui o arquivo CSV"). Também é preciso o **"Código NBS"**, informado no cadastro do serviço ou, em cada Ordem de Serviço, em "Editar Detalhes" → aba **"Lei da Transparência dos Impostos"**, ou ainda no Contrato de Serviço em "Editar Impostos e Retenções". O artigo, de 25/09/2026, não menciona Simples Nacional, MEI nem a NFS-e nacional. — [Omie Ajuda](https://ajuda.omie.com.br/pt-BR/articles/499060-importando-a-tabela-do-ibpt-servicos-e-nfs-e)
- **Emissor Nacional (portal público), como referência de rótulo**: um analista fiscal descreve o campo como **"Valor Aproximado dos Tributos - Informar alíquota do Simples Nacional"** e o trata como obrigatório (fórum, 04/02/2026). — [Contábeis fórum](https://www.contabeis.com.br/forum/tributos-estaduais-municipais/412631/emissor-nacional-de-nfs-e-valor-percentual-aproximado-do-total-dos-tributos-da-aliquota-do-sn/)
- **Asaas**: o release de 03/11/2026 sobre a migração para a NFS-e nacional cita a aba "Portal emissor" (em Notas fiscais > Configurações), o consentimento "Sim, autorizo", o Código de Tributação Nacional e o Código NBS no serviço, além das opções "Atualizar para novas e agendadas" e "Somente replicar em novas notas". **Não menciona** tributos aproximados nem a alíquota do Simples. Diz que para o MEI "nada muda", porque ele já emite pelo Emissor Nacional desde 2023. — [Blog Asaas, release](https://blog.asaas.com/release/mudancas-na-nfs-e-no-asaas/)
- **Asaas, página do produto**: "Selecione um serviço já cadastrado ou informe as alíquotas de imposto para que o Asaas faça o cálculo automático". Não especifica o campo pTotTribSN. — [Asaas Nota Fiscal](https://asaas.com/nota-fiscal)
- **Focus NFe** (API usada por ERPs): mapeia o campo como `percentual_total_tributos_simples_nacional` → pTotTribSN. — [Focus NFe guia SBC](https://focusnfe.com.br/guides/nfse/municipios-integrados/sao-bernardo-do-campo-sp/)

### Inferences
- O padrão de mercado é um **percentual único configurado uma vez** (por empresa ou por perfil de serviço), e não um valor digitado nota a nota. Só o vhsys também oferece a digitação manual por nota.
- Nenhum sistema pesquisado tem campos separados para MEI e ME/EPP. O que existe é **ocultação condicional**: o campo só aparece se a empresa estiver marcada como optante do Simples e emitir pelo Portal Nacional (Nibo). Nenhum artigo documenta explicitamente que o campo some para o MEI.
- A Omie parece continuar no modelo IBPT/NBS da Lei da Transparência (percentuais federal/estadual/municipal). Para ME/EPP no padrão nacional, isso equivaleria a enviar vTotTrib/pTotTrib em vez de pTotTribSN, o que é aceito, porque apenas um dos grupos deve ser enviado. Isso não foi confirmado na documentação da Omie.

### Gaps
- **Conta Azul, Bling, Tiny/Olist**: não encontrei artigo público com o nome ou o local do campo. O artigo do Bling (ajuda.bling.com.br/hc/pt-br/articles/35705278410775) retornou 403. O snippet indica apenas que os novos campos da NFS-e nacional ficam "no cadastro do serviço ou nas configurações de NFS-e", sem citar o rótulo.
- **Contabilizei, Agilize, Cora, Inter Empresas, QuickBooks, Granatum, MarketUp**: sem fonte sobre o campo. O artigo da Agilize sobre o Emissor Nacional (atualizado em 06/11/2026) não trata do percentual. — [Agilize](https://agilize.com.br/artigos/emitir-nota-fiscal-emissor-nacional)
- **Omie**: não há artigo sobre como fica o pTotTribSN para ME/EPP no padrão nacional.

## 2. Cálculo automático? De quais dados? Lembretes de atualização?

### Takeaway
Nenhum dos sistemas documentados calcula automaticamente a alíquota efetiva a partir do RBT12 ou do anexo para preencher o pTotTribSN. O usuário digita o percentual informado pelo contador ou apurado no PGDAS-D. A Monde diz expressamente que não atualiza o valor. Também não encontrei menção a lembrete mensal. A única automação documentada é a da Omie, que atualiza a tabela IBPT por token.

### Cited Findings
- **Nibo**: usar a "alíquota efetiva apurada no PGDAS-D, em percentual (%)". É entrada manual. O artigo não fala em atualização periódica nem em lembretes. — [Nibo Ajuda](https://ajuda.nibo.com.br/pt-BR/articles/16239453-como-informar-a-aliquota-do-simples-nacional-no-perfil-de-servico)
- **Monde**: "o Monde não atualiza esse percentual automaticamente". Usar o percentual da contabilidade, por exemplo a "alíquota efetiva do último DAS apurado, conforme orientação contábil". Sobre a periodicidade: "O ideal é combinar com a contabilidade a frequência de revisão desse valor." — [Monde Ajuda](https://ajuda.monde.com.br/pt-BR/articles/16023703-como-configurar-a-aliquota-efetiva-do-simples-nacional-na-emissao-de-nfs-e)
- **vhsys**: para ME/EPP, o valor "normalmente é preenchido com o número 3" e deve ser confirmado com o contador. É manual, um número fixo e não calculado. — [vhsys Ajuda](https://ajuda.vhsys.com.br/categorias/servicos/nota-fiscal-de-servico-nacional)
- **Omie (IBPT)**: com o token, "o Omie sempre irá atualizar automaticamente as suas informações da Tabela IBPT". Com o CSV, o usuário baixa a tabela pelo e-mail do IBPT cada vez que precisar. — [Omie Ajuda](https://ajuda.omie.com.br/pt-BR/articles/499060-importando-a-tabela-do-ibpt-servicos-e-nfs-e)
- **Prática contábil**: a resposta de um contador defende a alíquota "Efetiva, calculada com base na RB dos 12 meses anteriores". Sobre a opção do Emissor Nacional, diz que "A segunda opção permite fixar um percentual para todo o mês" (fórum, 11/02/2026). — [Contábeis fórum](https://www.contabeis.com.br/forum/tributos-estaduais-municipais/412631/emissor-nacional-de-nfs-e-valor-percentual-aproximado-do-total-dos-tributos-da-aliquota-do-sn/)
- **Divergência**: outra thread do Contábeis relata que "a maioria dos softwares / portais recomenda informar a alíquota total conforme tabela do Simples", ou seja, a nominal da faixa, enquanto outros defendem a efetiva. — [Contábeis fórum 411969](https://www.contabeis.com.br/forum/tributos-federais/411969/emissor-nacional-de-nfs-e-aliquota-do-simples-nacional/)
- **ACBr (componente usado por muitos ERPs Delphi)**: há relato de que, para passar com ME/EPP, foram enviados valores vTotTrib "tirados da tabela IBPT pelo código NBS" (6,00 cada), com dúvida do próprio autor sobre a correção (07/01/2026). — [Fórum ACBr](https://www.projetoacbr.com.br/forum/topic/88669-acbr-8698-rejei%C3%A7%C3%A3o-e0712-para-meepp-indtottrib-nunca-poder%C3%A1-ser-informado/)

### Inferences
- O mercado de PME trata o pTotTribSN como **parâmetro estático de configuração**, com o ônus da atualização mensal transferido ao usuário ou ao contador. Calcular automaticamente a alíquota efetiva (RBT12 × anexo, com parcela a deduzir) seria um diferencial, porque nenhum concorrente documentado faz isso.
- Valores "chutados" (3 para ME/EPP, 2,00 como fallback no vhsys) indicam que parte do mercado trata o campo como uma formalidade para passar na validação, e não como transparência fiel.

### Gaps
- Não encontrei sistema que puxe a alíquota do PGDAS-D/DAS por integração, nem que envie lembrete mensal para revisar o percentual.
- Conta Azul, Bling e Tiny: comportamento de cálculo desconhecido.

## 3. Comportamento padrão quando o usuário deixa vazio (ME/EPP e MEI)

### Takeaway
Para ME/EPP, deixar o campo vazio faz alguns sistemas enviarem **0,00%**: a nota sai dizendo 0% de tributos (Monde) ou é rejeitada (vhsys). Para o MEI, a regra nacional proíbe informar o pTotTribSN (E0710). Mesmo assim, componentes como o ACBr chegaram a gerar a tag por engano.

### Cited Findings
- **Monde**: se a empresa for do Simples, emitir pelo Portal Nacional e deixar o campo vazio, "a nota poderá sair com 0,00% de percentual aproximado de tributos". — [Monde Ajuda](https://ajuda.monde.com.br/pt-BR/articles/16023703-como-configurar-a-aliquota-efetiva-do-simples-nacional-na-emissao-de-nfs-e)
- **vhsys**: enviar o campo zerado gera a rejeição "Para ME/EPP somente um dos 3 poderá ser informado: grupo vTotTrib ou pTotTrib ou pTotTribSN". A correção é informar um valor diferente de 0 nos parâmetros. O artigo também orienta: "existem casos onde essa TAG não existe no XML, então preencha com 2,00". — [vhsys Ajuda](https://ajuda.vhsys.com.br/categorias/servicos/nota-fiscal-de-servico-nacional)
- **vhsys, MEI**: o artigo diz que, para o MEI, o valor "costuma ser 2". Isso **conflita** com a regra E0710 relatada no fórum ACBr, segundo a qual o MEI não pode informar o pTotTribSN. Pode ser que o artigo se refira a outro campo. — [vhsys Ajuda](https://ajuda.vhsys.com.br/categorias/servicos/nota-fiscal-de-servico-nacional); contraste com o [Fórum ACBr](https://www.projetoacbr.com.br/forum/topic/88669-acbr-8698-rejei%C3%A7%C3%A3o-e0712-para-meepp-indtottrib-nunca-poder%C3%A1-ser-informado/)
- **ACBr**: o código só grava a tag quando `pTotTribSN > 0`. — snippet do [Buscador NCM / ACBr](https://buscadorncm.com.br/nfse/tags-xml/ptottribsn) (via resultado de busca; não verificado no fonte)
- **Projeto open source "sakura-system-ace"** (GitHub, issue #866 e PR #882): o campo vazio enviava 0 ("0 provisório"), e a correção proposta é um campo "Percentual aproximado dos tributos do Simples" nos Dados fiscais, com aviso na tela. Fonte de baixa relevância, visto apenas no snippet. — [GitHub issue #866](https://github.com/sakura-corp/sakura-system-ace/issues/866)
- **Asaas**: no MEI "nada muda", pois ele já emitia pelo Emissor Nacional desde 2023. O release não descreve o comportamento padrão do campo. — [Blog Asaas](https://blog.asaas.com/release/mudancas-na-nfs-e-no-asaas/)
- **Nibo**: sem a condição "optante + Portal Nacional + certificado", o perfil só mostra os campos detalhados federal/estadual/municipal. O artigo não diz o que acontece se ficarem vazios. — [Nibo Ajuda](https://ajuda.nibo.com.br/pt-BR/articles/16239453-como-informar-a-aliquota-do-simples-nacional-no-perfil-de-servico)

### Inferences
- Para ME/EPP há três caminhos aceitos pelo leiaute (apenas um por nota): vTotTrib (valores), pTotTrib (percentuais por esfera) ou pTotTribSN. O vazio não é um padrão seguro. Um padrão bom seria bloquear a emissão ou avisar quando o percentual não estiver configurado, em vez de enviar 0.
- Para o MEI, o comportamento correto parece ser **não enviar o pTotTribSN**. Segundo o relato do fórum ACBr, o próprio portal nacional gera `<indTotTrib>0</indTotTrib>` para o MEI.

### Gaps
- Não há documentação oficial de Conta Azul, Bling, Tiny ou Asaas sobre o comportamento com o campo vazio.

## 4. Artigos de suporte, releases e threads sobre rejeições (E0710, E0712, E0713) e mudanças em nov-dez/2026

### Takeaway
As rejeições relacionadas aparecem sobretudo em fóruns de desenvolvedores (ACBr, dez/2025 a fev/2026) e em ajudas pontuais (vhsys). As coleções de rejeições de NFS-e nacional da Omie não têm artigo sobre E0710/E0712/E0713. As regras relatadas: ME/EPP **não envia indTotTrib** (E0712), MEI **não envia pTotTribSN** (E0710), não optante não envia indTotTrib nem pTotTribSN (E0713), e o totTrib aceita só uma das opções.

### Cited Findings
- **E0712**: "Para ME/EPP indTotTrib nunca poderá ser informado", aplicada quando a situação do emitente perante o Simples Nacional na data de competência for ME/EPP. — [Buscador NCM E0712](https://buscadorncm.com.br/nfse/erros/e0712) (terceiro, via snippet)
- **E0713**: para emitente "Não Optante", indTotTrib e pTotTribSN "nunca poderá ser informado". — [Buscador NCM E0713](https://buscadorncm.com.br/nfse/erros/e0713) (via snippet)
- **E0710** (MEI): "Para MEI o valor percentual aproximado do total dos tributos da alíquota do Simples Nacional (%) não pode ser informado". Relato de 26/02/2026, Salvador/BA: o componente ACBr gerava `<pTotTribSN>0.00</pTotTribSN>` mesmo com o campo omitido. — [Fórum ACBr](https://www.projetoacbr.com.br/forum/topic/88669-acbr-8698-rejei%C3%A7%C3%A3o-e0712-para-meepp-indtottrib-nunca-poder%C3%A1-ser-informado/)
- **Thread ACBr-8698 (E0712)**: começou em 29/12/2025, com o componente gravando `indTotTrib = 0` em notas de ME/EPP. O consultor do projeto explicou (06/01/2026) que o grupo totTrib aceita apenas uma das opções (vTotTrib, pTotTrib, indTotTrib ou pTotTribSN), que ME/EPP não envia indTotTrib e que MEI não envia pTotTribSN. A solução confirmada por um usuário (07/01/2026) foi "Quando o cliente for ME/EPP, vocês precisam informar indNao e informar a aliquota do SN, campo pTotTribSN", e o usuário respondeu "é isso. Assim passa." Houve relatos conflitantes: com indSim funcionou para um, e com indNao o erro persistiu para outro. — [Fórum ACBr](https://www.projetoacbr.com.br/forum/topic/88669-acbr-8698-rejei%C3%A7%C3%A3o-e0712-para-meepp-indtottrib-nunca-poder%C3%A1-ser-informado/)
- **vhsys (revisado em 08/12/2026)**: documenta a rejeição "Para ME/EPP somente um dos 3 poderá ser informado: grupo vTotTrib ou pTotTrib ou pTotTribSN", causada pelo envio do campo zerado. O artigo não cita o código. — [vhsys Ajuda](https://ajuda.vhsys.com.br/categorias/servicos/nota-fiscal-de-servico-nacional)
- **Alterdata**: tem artigos de rejeição de schema (RNG6110), "The element totTrib ... has invalid child element pTotTribSN". A orientação é limpar o campo "Valor dos tributos do Simples Nacional" na configuração e reenviar. — [Alterdata Ajuda](https://ajuda.alterdata.com.br/packfinbase/rejeicoes-nfse-saiba-como-corrigir/rng6110-falha-schema-xml-sugestao-para-correcao-the-element-tottrib-in-namespace-http-www-sped-fazenda-gov-br-nfse-has-invalid-child-element-ptottribsn-in-namespace-http-www-sped-fazenda-gov-br-nfse)
- **Omie**: a coleção "SEFIN Nac NFS-e" tem 17 artigos de rejeição (E0539, E0240, L1037, E8214, E1067, E3741, E0160, E0116, E0014, E0120, E1010, E0010 etc.), **nenhum** sobre E0710/E0712/E0713 ou totTrib. — [Omie coleção SEFIN Nac](https://ajuda.omie.com.br/pt-BR/collections/14351028-sefinnacnfse)
- **Releases de nov/2026**: o Asaas publicou em 03/11/2026 a migração das ME/EPP para o Portal Nacional, sem menção ao totTrib. O vhsys publicou em 05/11/2026 e revisou em 08/12/2026. A Agilize atualizou seu guia em 06/11/2026, também sem tratar do campo. — [Asaas](https://blog.asaas.com/release/mudancas-na-nfs-e-no-asaas/); [vhsys](https://ajuda.vhsys.com.br/categorias/servicos/nota-fiscal-de-servico-nacional); [Agilize](https://agilize.com.br/artigos/emitir-nota-fiscal-emissor-nacional)
- **FAQ oficial**: a página da NFS-e publicou versões sucessivas de perguntas frequentes (v1.2 de 27/10/2026, v1.3 de 06/11, v1.4 de 18/11 e v1.5 de 23/11/2026). Seu conteúdo sobre o totTrib não foi lido nesta pesquisa. — [FAQ v1.5 gov.br](https://www.gov.br/nfse/pt-br/perguntas-frequentes/perguntas-frequentes-nfs-e-v1-5-20261123.pdf)

### Inferences
- As rejeições do totTrib vêm de três fontes: (a) envio de indTotTrib para ME/EPP (E0712); (b) envio de pTotTribSN para MEI (E0710); (c) envio de mais de uma opção, ou de pTotTribSN zerado, para ME/EPP. Um emissor robusto deve decidir o grupo pelo regime **na data de competência**: ME/EPP envia só o pTotTribSN (ou o vTotTrib/pTotTrib), MEI segue o comportamento do portal, sem o pTotTribSN, e o não optante não envia indTotTrib/pTotTribSN.
- A obrigatoriedade para ME/EPP desde nov/2026 deve gerar mais chamados desse tipo, mas não encontrei threads de Reclame Aqui ou de comunidades de nov-dez/2026 sobre o assunto.

### Gaps
- Não li o texto oficial do anexo de regras de validação (as regras E0710/E0712/E0713 citadas vêm de terceiros e de fórum).
- Não encontrei threads de Reclame Aqui, comunidades ou vídeos do YouTube de nov-dez/2026 sobre esses erros em Conta Azul, Bling, Tiny, Nibo ou Asaas.
- E0711 não foi encontrado. A mensagem "somente um dos 3 poderá ser informado" do vhsys pode corresponder a ele, mas isso não foi confirmado.
