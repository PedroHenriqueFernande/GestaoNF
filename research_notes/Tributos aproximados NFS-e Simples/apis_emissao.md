# Como as APIs de emissão de NFS-e tratam o "total aproximado de tributos" (grupo totTrib) para MEI e ME/EPP do Simples Nacional

Escopo: NFE.io, Focus NFe, eNotas, PlugNotas/TecnoSpeed, Nuvem Fiscal, Webmania (+ ACBr, Alterdata ISS-Easy como referências de integradores). Pesquisa feita em 08/12/2026. Nível de evidência por provedor é muito desigual: só a Focus NFe publica o mapeamento campo a campo do totTrib no padrão nacional. Para os demais, a documentação pública acessível não cobre o campo, ou não consegui acessá-la (Nuvem Fiscal, PlugNotas: páginas renderizadas por JS ou domínio inacessível).

## 1. Quais campos JSON de cada provedor mapeiam pTotTribSN / pTotTrib / vTotTrib / indTotTrib (NFS-e padrão nacional)?

### Takeaway
A Focus NFe é a única com mapeamento público e explícito: `percentual_total_tributos_simples_nacional` (pTotTribSN), `percentual_total_tributos_federais|estaduais|municipais` (pTotTrib*), `valor_total_tributos_federais|estaduais|municipais` (vTotTrib*) e `indicador_total_tributacao` (indTotTrib), todos opcionais no JSON, com o regime em `codigo_opcao_simples_nacional` (opSimpNac 1/2/3). A NFE.io usa objetos próprios (`approximateTax` simplificado e `approximateTotals` detalhado), sem campo específico documentado para a alíquota do Simples. Para eNotas, PlugNotas, Nuvem Fiscal e Webmania não encontrei o nome do campo.

### Cited Findings

**Referência do leiaute (para comparar com os provedores)**
- pTotTribSN: "Valor percentual aproximado do total dos tributos da alíquota do Simples Nacional (%)", caminho `NFSe/infNFSe/DPS/infDPS/valores/trib/totTrib/pTotTribSN`, tipo TSDec2V2, tamanho 1-2V2, padrão `0|0\.[0-9]{2}|[1-9]{1}[0-9]{0,1}(\.[0-9]{2})?`, declarado no Anexo I e no Anexo VI v1.04.02 (NT 009, produção restrita desde 20/10/2026). Fonte terceira, não oficial — [NCM Buscador pTotTribSN](https://buscadorncm.com.br/nfse/tags-xml/ptottribsn)
- indTotTrib faz parte de um elemento *choice* junto com os grupos vTotTrib, pTotTrib e pTotTribSN; só um deve ser preenchido — [Senior, NFS-e na Reforma Tributária](https://documentacao.senior.com.br/seniorxplatform/manual-do-usuario/erp/mercado/faturamento/nota-servico-reforma.htm) (via snippet de busca)

**Focus NFe** (endpoint base `https://api.focusnfe.com.br/v2/nfsen`, com payload próprio, diferente da NFS-e municipal — [Focus, guia Ambiente Nacional](https://focusnfe.com.br/guides/nfse/municipios-integrados/municipios-da-nfse-nacional/))
- Tabela oficial de campos da DPS nacional (produção), grupo totTrib — [Focus, campos EmissaoDPSXml](https://campos.focusnfe.com.br/nfse_nacional/EmissaoDPSXml.html):
  - `$.valor_total_tributos_federais` → vTotTribFed, Decimal[15.2], opcional, valor aproximado em R$ dos tributos federais
  - `$.valor_total_tributos_estaduais` → vTotTribEst, Decimal[15.2], opcional
  - `$.valor_total_tributos_municipais` → vTotTribMun, Decimal[15.2], opcional
  - `$.percentual_total_tributos_federais` → pTotTribFed, Decimal[2.2], opcional
  - `$.percentual_total_tributos_estaduais` → pTotTribEst, Decimal[2.2], opcional
  - `$.percentual_total_tributos_municipais` → pTotTribMun, Decimal[2.2], opcional
  - `$.indicador_total_tributacao` → indTotTrib, "tag only", opcional; único valor aceito `0` = "Não"; a descrição diz que, se informado, o emitente opta por não informar valores estimados de tributos; a tabela registra "0: Não (valor default)."
  - `$.percentual_total_tributos_simples_nacional` → pTotTribSN, Decimal[2.2], opcional, "percentual aproximado do total dos tributos da alíquota do Simples Nacional"
- Regime na mesma tabela — [Focus, campos EmissaoDPSXml](https://campos.focusnfe.com.br/nfse_nacional/EmissaoDPSXml.html):
  - `$.codigo_opcao_simples_nacional` → opSimpNac, **obrigatório**: `1` Não optante; `2` Optante MEI; `3` Optante ME/EPP
  - `$.regime_tributario_simples_nacional` → regApTribSN, opcional: `1` federais e municipal pelo SN; `2` federais pelo SN e ISSQN fora do SN; `3` federais e municipal fora do SN
- Os exemplos JSON do guia do Ambiente Nacional enviam `percentual_total_tributos_federais` como string (`"10.38"`), `percentual_total_tributos_estaduais` (`"0.00"`), `percentual_total_tributos_municipais` (`"2.50"`), `indicador_total_tributacao: null` e `codigo_opcao_simples_nacional: 1`; nenhum exemplo usa `percentual_total_tributos_simples_nacional` — [Focus, guia Ambiente Nacional](https://focusnfe.com.br/guides/nfse/municipios-integrados/municipios-da-nfse-nacional/)
- A página de referência "Emitir" (`emitir_dps_nacional`) não lista os campos totTrib; descreve `codigo_opcao_simples_nacional` (string) só como "Situação perante Simples Nacional" e remete à tabela de campos em `campos.focusnfe.com.br` — [Focus, referência Emitir DPS nacional](https://doc.focusnfe.com.br/reference/emitir_dps_nacional.md)
- O mesmo nome `percentual_total_tributos_simples_nacional` → pTotTribSN aparece também em guias municipais (ex.: São Bernardo do Campo/SP) — [Focus, guia São Bernardo do Campo](https://focusnfe.com.br/guides/nfse/municipios-integrados/sao-bernardo-do-campo-sp/) (via snippet de busca)

**NFE.io**
- Layout NFS-e RTC: `approximateTax` (objeto, opcional), finalidade "Atender à 'Lei De Olho no Imposto', informando a carga tributária aproximada", estrutura simplificada com percentual total (`totalRate`) ou valor total (`totalAmount`); e `approximateTotals` (objeto, opcional), detalhado por esfera: `federal`, `state`, `municipal` (cada um com `rate` e `amount`) e `rate`/`amount` totais. Tipos dos subcampos e obrigatoriedade não informados — [NFE.io, Documentação layout NFS-e RTC](https://nfe.io/docs/documentacao/reforma-tributaria/conceitos-funcionais/nota-fiscal-de-servico/documentacao-layout-nfse-rtc/index.md)
- A doc não menciona pTotTribSN, indTotTrib, campo específico de alíquota do Simples, nem regras MEI/ME/EPP — [mesma fonte](https://nfe.io/docs/documentacao/reforma-tributaria/conceitos-funcionais/nota-fiscal-de-servico/documentacao-layout-nfse-rtc/index.md)

**eNotas (Gateway)**
- Uma página da eNotas mostra `percentualAproximadoTributos` aninhado em `impostos` de um item de produto, com subobjeto `detalhado`; snippet truncado, aparentemente contexto de NF-e/produto, não NFS-e nacional — [eNotas](https://enotas.com.br/?p=3932) (via snippet de busca; não verificado na página)

**PlugNotas / TecnoSpeed**
- Não encontrei o nome do campo. A página `docs.plugnotas.com.br` retornou só o título "Documentação API PlugNotas" (renderização por JS) — [PlugNotas docs](https://docs.plugnotas.com.br/)
- Post do blog da TecnoSpeed sobre NFS-e Nacional no Simples (11/08/2026) não trata de totTrib/pTotTribSN — [TecnoSpeed blog](https://blog.tecnospeed.com.br/nfs-e-nacional-no-simples-nacional/)

**Nuvem Fiscal**
- Não consegui acessar a referência da API (`dev.nuvemfiscal.com.br` não resolveu; modelos do SDK no GitHub retornaram 404). Existe o SDK Ruby com `NfseApi` — [rubydoc NuvemfiscalSdkRuby::NfseApi](https://www.rubydoc.info/gems/nuvemfiscal_sdk_ruby/NuvemfiscalSdkRuby/NfseApi)

**Webmania**
- Artigo de ajuda (29/10/2026) cobre migração do Simples ao padrão nacional, classes de imposto (aba Serviço: "Código do Serviço, Código NBS, Consumidor Final e Código Indicador da Operação"; aba IBS/CBS) e tributação JSON "1 (Tributável), 2 (Imunidade) ou 4 (Não incidência)", mas nada sobre tributos aproximados/pTotTribSN — [Webmania ajuda](https://ajuda.webmania.com.br/pt-BR/articles/17772693-simples-nacional-obrigatoriedade-da-nfs-e-nacional-comeca-em-novembro)

**Spedy / Migrate**
- Nenhum resultado específico encontrado nas buscas.

### Inferences
- O padrão Focus (campos planos `percentual_total_tributos_*`, `valor_total_tributos_*`, `indicador_total_tributacao`) é um espelho 1:1 do XML; a NFE.io abstrai em objetos (`approximateTax`/`approximateTotals`) e não expõe pTotTribSN explicitamente — não ficou claro como a NFE.io gera pTotTribSN para ME/EPP (talvez a partir de `approximateTax.totalRate`, mas isso não está documentado).
- A Focus marca todos os campos totTrib como "opcionais" no JSON, embora o XSD exija exatamente um dos quatro choices; ou a Focus preenche algo por padrão (a tabela sugere indTotTrib=0 como "default"), ou a omissão leva a rejeição. Não há documentação explícita do comportamento.

### Gaps
- Nomes exatos de campos de eNotas, PlugNotas, Nuvem Fiscal, Webmania, Spedy e Migrate para pTotTribSN/indTotTrib no padrão nacional: documentação não acessível ou inexistente publicamente.
- Tipos e obrigatoriedade dos subcampos `totalRate`/`totalAmount` da NFE.io.

## 2. O provedor preenche automaticamente quando omitido (IBPT, alíquota do Simples no cadastro, indTotTrib=0)? O que acontece com ME/EPP (E0712)?

### Takeaway
Nenhum provedor documenta publicamente um cálculo automático de pTotTribSN a partir de alíquota efetiva/RBT12. A NFE.io diz que, se nenhum grupo for enviado, "o sistema calcula automaticamente" o `approximateTax`, sem dizer a fonte (IBPT ou outra). A Focus registra indTotTrib=0 como "valor default", o que, se aplicado a ME/EPP, cairia justamente na rejeição E0712 — não há nota da Focus tratando isso.

### Cited Findings
- NFE.io: se nem `approximateTax` nem `approximateTotals` forem preenchidos, o sistema calcula o valor automaticamente e preenche `approximateTax`; o método de cálculo não é informado — [NFE.io, layout NFS-e RTC](https://nfe.io/docs/documentacao/reforma-tributaria/conceitos-funcionais/nota-fiscal-de-servico/documentacao-layout-nfse-rtc/index.md)
- NFE.io: o cálculo automático de impostos (ISS/retenções) usa o `cityServiceCode` para buscar alíquotas configuradas para a prefeitura do emissor; "é possível customizar o cálculo de impostos utilizando o CNPJ da empresa emissora"; configurações feitas pela equipe de suporte; enviar `issRate`/`issAmount` desliga o cálculo automático. A página não fala de tributos aproximados/IBPT/Simples — [NFE.io, cálculo automático de impostos](https://nfe.io/docs/documentacao/nota-fiscal-servico-eletronica/duvidas/cenarios-de-emissao/calculo-automatico-impostos/index.md)
- NFE.io (blog, marketing): o valor aproximado dos tributos via IBPT é aritmético, por item, somado no totalizador; chave e versão da tabela IBPT devem ir em Informações Complementares — [NFE.io blog IBPT](https://nfe.io/blog/gestao-empresarial/ibpt-o-que-e-o-indice-e-como-ele-impacta-a-tributacao-das-empresas/) (via snippet de busca; não liga explicitamente ao `approximateTax`)
- Focus NFe: indTotTrib aceita só `0` ("Não"), com a anotação "0: Não (valor default)."; nenhum default documentado para opSimpNac/regApTribSN; nenhuma menção a IBPT ou cálculo automático — [Focus, campos EmissaoDPSXml](https://campos.focusnfe.com.br/nfse_nacional/EmissaoDPSXml.html)
- Focus NFe: erros de pré-validação (campos essenciais ausentes, formato incorreto, problemas no cadastro do prestador) retornam de forma síncrona (`requisicao_invalida` HTTP 400, `erro_validacao` HTTP 422) — [Focus, referência Emitir DPS nacional](https://doc.focusnfe.com.br/reference/emitir_dps_nacional.md)
- TecnoSpeed/PlugNotas: "você apenas informa alíquota e os valores dos serviços, que a nossa API calcula automaticamente os tributos, base de cálculo e totais" (genérico, não específico do totTrib) — [TecnoSpeed blog, recursos PlugNotas](https://blog.tecnospeed.com.br/plugnotas/) (via snippet de busca)
- ACBr (componente open source, não API SaaS, mas usado por muitos ERPs): em jan/2026 usuários receberam E0712 "Para ME/EPP indTotTrib nunca poderá ser informado."; a resposta marcada como solução diz que, pelo Anexo I, ME/EPP não pode gerar indTotTrib e deve gerar só `pTotTribSN`; outro usuário relatou sucesso com `Servico.Valores.totTrib.indTotTrib := indNao;` mais a alíquota do SN em pTotTribSN; tarefa ACBR-8698 aberta em 04/01 sem desfecho registrado — [Fórum Projeto ACBr](https://www.projetoacbr.com.br/forum/topic/88669-acbr-8698-rejei%C3%A7%C3%A3o-e0712-para-meepp-indtottrib-nunca-poder%C3%A1-ser-informado/)
- ACBr, caso MEI (26/02, Salvador/BA): E0710 ("Para MEI o valor percentual aproximado... não pode ser informado"); com `indTotTrib=0` no INI o componente ainda gerou `pTotTribSN`; sem solução registrada — [mesma fonte](https://www.projetoacbr.com.br/forum/topic/88669-acbr-8698-rejei%C3%A7%C3%A3o-e0712-para-meepp-indtottrib-nunca-poder%C3%A1-ser-informado/)
- Prática contábil (opinião, não norma): a maioria dos softwares/portais recomenda informar a alíquota total da tabela do Simples efetivamente suportada no período (efetiva, não nominal) — [Contábeis fórum](https://www.contabeis.com.br/forum/tributos-estaduais-municipais/412631/emissor-nacional-de-nfs-e-valor-percentual-aproximado-do-total-dos-tributos-da-aliquota-do-sn/); guia da Agilize orienta escolher "Informar alíquota do Simples Nacional" e usar a alíquota do mês corrente, alertando que a de mês anterior distorce o valor — [Agilize](https://agilize.com.br/artigos/?p=1914) (via snippet de busca)

### Inferences
- Pela combinação E0710 (MEI não pode pTotTribSN), E0712 (ME/EPP não pode indTotTrib) e E0713 (Não Optante não pode indTotTrib nem pTotTribSN), a única opção válida para ME/EPP é enviar pTotTribSN (ou, presumivelmente, vTotTrib/pTotTrib por esfera, que nenhuma regra citada proíbe). Para MEI sobram indTotTrib=0 ou vTotTrib/pTotTrib. Uma integração que mande indTotTrib=0 como "default" para todos (padrão comum antes de nov/2026, quando só MEI usava o nacional) quebra para ME/EPP.
- O relato do ACBr sugere que a regra E0712 passou a ser aplicada por volta de jan/2026 e pegou integradores de surpresa.
- O `indTotTrib := indNao` do ACBr provavelmente significa "não gerar a tag indTotTrib" (enum interno), e não "enviar indTotTrib=0"; isso conciliaria as duas respostas do fórum. Não confirmado.

### Gaps
- Se Focus, NFE.io, PlugNotas, Nuvem Fiscal, eNotas ou Webmania calculam pTotTribSN a partir da alíquota efetiva/RBT12 ou de tabela IBPT: nada documentado publicamente.
- Comportamento da Focus quando nenhum campo totTrib é enviado para ME/EPP (default indTotTrib=0 → E0712? ou outra lógica?).
- Fonte usada pelo cálculo automático do `approximateTax` da NFE.io.

## 3. O valor fica no cadastro da empresa/emitente, no serviço ou é enviado por nota?

### Takeaway
Nas APIs com documentação (Focus, NFE.io), os campos de tributos aproximados vão **por nota** (no payload da DPS). O regime (opSimpNac) também vai por nota na Focus. Configuração no cadastro aparece em integradores de ERP (Alterdata ISS-Easy: campo da alíquota do Simples por empresa) e na NFE.io (customização por CNPJ via suporte, para impostos em geral).

### Cited Findings
- Focus: `percentual_total_tributos_simples_nacional` e demais campos totTrib, e `codigo_opcao_simples_nacional` (obrigatório) fazem parte do JSON da DPS, ou seja, por nota — [Focus, campos EmissaoDPSXml](https://campos.focusnfe.com.br/nfse_nacional/EmissaoDPSXml.html)
- Focus: no cadastro da empresa, o guia nacional só cita habilitar o ambiente nacional (`habilita_nfsen_homologacao`, `habilita_nfsen_producao` ou aba Documentos Fiscais); não menciona regime/alíquota no cadastro — [Focus, guia Ambiente Nacional](https://focusnfe.com.br/guides/nfse/municipios-integrados/municipios-da-nfse-nacional/)
- NFE.io: `approximateTax`/`approximateTotals` listados como grupos opcionais da requisição da nota — [NFE.io, layout NFS-e RTC](https://nfe.io/docs/documentacao/reforma-tributaria/conceitos-funcionais/nota-fiscal-de-servico/documentacao-layout-nfse-rtc/index.md); customização de cálculo por CNPJ do emissor feita pelo suporte — [NFE.io, cálculo automático](https://nfe.io/docs/documentacao/nota-fiscal-servico-eletronica/duvidas/cenarios-de-emissao/calculo-automatico-impostos/index.md)
- Webmania: parâmetros fiscais ficam em "classes de imposto" no painel (abas Serviço e IBS/CBS) e no cadastro a orientação é verificar se a empresa está marcada como "Simples Nacional ou MEI"; não cita tributos aproximados — [Webmania ajuda](https://ajuda.webmania.com.br/pt-BR/articles/17772693-simples-nacional-obrigatoriedade-da-nfs-e-nacional-comeca-em-novembro)
- Alterdata ISS-Easy (integrador para o Portal Nacional): campo "Valor percentual aproximado do total dos tributos da alíquota do Simples Nacional (%)" na aba Configurações específicas do cadastro da empresa; "Esse valor é específico de cada empresa e deve ser informado apenas se a mesma for optante do Simples Nacional."; se o XML do sistema de origem trouxer `<PercentualTotalTributosAliquotaSimplesNacional>` preenchido, prevalece sobre o cadastro — [Alterdata ISS-Easy](https://ajuda.alterdata.com.br/isseasy/cadastrar-empresa-iss-easy/configuracoes-especificas-provedor-portal-nacional)

### Inferences
- O padrão de mercado observado é "por nota na API + default no cadastro do integrador/ERP" (Alterdata: cadastro com override por documento). Para o GestãoNF, isso é análogo a guardar a alíquota no cadastro da empresa e permitir override por nota.

### Gaps
- PlugNotas, Nuvem Fiscal e eNotas: se aceitam a alíquota do Simples no cadastro da empresa (ex.: objeto `nfse.config` da Nuvem Fiscal) — não verificado.

## 4. Changelogs/blogs nov–dez/2026 sobre obrigatoriedade ME/EPP e erros E0710/E0712/E0713

### Takeaway
Os provedores publicaram avisos sobre a obrigatoriedade do padrão nacional para o Simples (Webmania: a partir de 01/11/2026; Focus: "previsão" para nov/2026), mas nenhum aviso encontrado trata do totTrib/pTotTribSN nem das rejeições E0710/E0712/E0713. As orientações sobre esses erros vêm de fóruns e bases de suporte de ERPs (ACBr, Domínio, Alterdata) e de referências de terceiros.

### Cited Findings
- Webmania (29/10/2026): "A partir de 01/11/2026, empresas optantes pelo Simples Nacional passam a emitir" no padrão nacional; migração de layout feita automaticamente — [Webmania ajuda](https://ajuda.webmania.com.br/pt-BR/articles/17772693-simples-nacional-obrigatoriedade-da-nfs-e-nacional-comeca-em-novembro)
- Focus: MEI obrigatório no Ambiente Nacional desde set/2023; para ME/EPP a obrigação "tem previsão de ser obrigatória" a partir de nov/2026, data sujeita a mudança — [Focus, guia Ambiente Nacional](https://focusnfe.com.br/guides/nfse/municipios-integrados/municipios-da-nfse-nacional/)
- TecnoSpeed: artigo de 11/08/2026 sobre NFS-e Nacional no Simples para ME/EPP — [TecnoSpeed blog](https://blog.tecnospeed.com.br/nfs-e-nacional-no-simples-nacional/); versões do artigo de obrigatoriedade divergem quanto à data (nov/2026 citando Resolução CGSN 191/2026 vs set/2026 citando CGSN 189/2026) — [TecnoSpeed blog ?p=35302](https://blog.tecnospeed.com.br/?p=35302) (via snippet de busca; conflito não resolvido)
- TecnoSpeed, lista de rejeições (jan/2026): cita E0602/E0617 "Alíquota não permitida" quando se envia alíquota para prestador não optante do SN; não cita E0710/E0712/E0713 — [TecnoSpeed, principais rejeições](https://blog.tecnospeed.com.br/principais-rejeicoes-da-nfs-e/) (via snippet de busca)
- E0710: "Se a situação do emitente da DPS perante o Simples Nacional na data de competência informada for MEI", o choice pTotTribSN "nunca poderá ser informado." — [NCM Buscador pTotTribSN](https://buscadorncm.com.br/nfse/tags-xml/ptottribsn)
- E0712: texto de rejeição "Para ME/EPP indTotTrib nunca poderá ser informado." — [Fórum Projeto ACBr](https://www.projetoacbr.com.br/forum/topic/88669-acbr-8698-rejei%C3%A7%C3%A3o-e0712-para-meepp-indtottrib-nunca-poder%C3%A1-ser-informado/); regra: emitente ME/EPP do SN na data de competência → choice indTotTrib nunca poderá ser informado — [NCM Buscador E0712](https://buscadorncm.com.br/nfse/erros/e0712). Obs.: outra página do mesmo site associa E0712 à regra de Não Optante, provável erro de rotulagem — [NCM Buscador indTotTrib](https://buscadorncm.com.br/nfse/tags-xml/indtottrib) (via snippet)
- E0713: "Se a situação do emitente da DPS perante o Simples Nacional na data de competência informada for Não Optante", indTotTrib e pTotTribSN "nunca poderá ser informado." — [NCM Buscador pTotTribSN](https://buscadorncm.com.br/nfse/tags-xml/ptottribsn); mensagem: "Para Não Optante do SN os campos, indicador de informação de valor total de tributos e percentual aproximado do total dos tributos da alíquota do Simples Nacional (%), não podem ser informado." — [NCM Buscador E0713](https://buscadorncm.com.br/nfse/erros/e0713) (via snippet)
- Domínio (Thomson Reuters): E0713 costuma ocorrer quando o parâmetro de regime tributário está mal configurado e o sistema envia a tag de totais do Simples no XML — [Domínio suporte](https://suporte.dominioatendimento.com/central/faces/solucao.html?codigo=12596) (via snippet de busca)
- Schema: Alterdata documenta rejeição RNG6110 "The element 'totTrib' ... has invalid child element 'pTotTribSN'", ligada ao preenchimento da aba de Configurações específicas do ISS-Easy (página não carregou no fetch; título via busca) — [Alterdata RNG6110](https://ajuda.alterdata.com.br/packfinbase/rejeicoes-nfse-saiba-como-corrigir/rng6110-falha-schema-xml-sugestao-para-correcao-the-element-tottrib-in-namespace-http-www-sped-fazenda-gov-br-nfse-has-invalid-child-element-ptottribsn-in-namespace-http-www-sped-fazenda-gov-br-nfse)
- TOTVS TSS: correção de erro de schema em que `pTotTribFed` continha valor monetário no lugar de percentual — [TOTVS TDN NFS-e Nacional](https://tdn.totvs.com/display/public/TSS/Nfs-e+Nacional) (via snippet de busca)

### Inferences
- Rejeição de schema RNG6110 com pTotTribSN como "invalid child" indica envio de mais de um choice ao mesmo tempo (ex.: indTotTrib + pTotTribSN) ou ordem errada; é o mesmo sintoma que aparece se a integração mantiver indTotTrib=0 "default" e acrescentar pTotTribSN.
- Mapa de decisão que se extrai das regras: MEI (opSimpNac=2) → indTotTrib=0 ou vTotTrib/pTotTrib (nunca pTotTribSN, E0710); ME/EPP (opSimpNac=3) → pTotTribSN (nunca indTotTrib, E0712); Não optante (opSimpNac=1) → vTotTrib ou pTotTrib (nunca indTotTrib nem pTotTribSN, E0713).

### Gaps
- Não encontrei texto oficial do Anexo I/gov.br para E0710/E0712/E0713 nesta pesquisa (apenas fontes de terceiros e fórum); outro pesquisador deve confirmar no leiaute oficial.
- Nenhum changelog de provedor (Focus, NFE.io, PlugNotas, Nuvem Fiscal, eNotas, Webmania, Spedy, Migrate) de nov–dez/2026 específico sobre totTrib/pTotTribSN foi encontrado.
