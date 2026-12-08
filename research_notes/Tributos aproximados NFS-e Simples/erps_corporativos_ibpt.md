# ERPs corporativos e ecossistema IBPT: total aproximado de tributos (Lei 12.741/2012) na NFS-e padrão nacional para o Simples Nacional

Data da pesquisa: 08/12/2026. Observação de método: as páginas da TOTVS (tdn.totvs.com e centraldeatendimento.totvs.com) e os PDFs de FAQ do gov.br/nfse recusaram o acesso automatizado (403/404). O conteúdo atribuído a elas abaixo vem dos trechos indexados pelos buscadores e está marcado como "trecho indexado". Tudo o que foi lido na página inteira está marcado como "página lida".

Contexto do leiaute (para o redator): o grupo `totTrib` fica em `DPS/infDPS/valores/trib/totTrib` e é um *choice* entre `vTotTrib` (valores R$ por ente: `vTotTribFed`, `vTotTribEst`, `vTotTribMun`), `pTotTrib` (percentuais por ente: `pTotTribFed`, `pTotTribEst`, `pTotTribMun`), `pTotTribSN` (percentual único do Simples) e `indTotTrib` (indicador de "não informar"). Só um deles pode ir no XML — [Senior, página lida](https://documentacao.senior.com.br/seniorxplatform/manual-do-usuario/erp/mercado/faturamento/nota-servico-reforma.htm); [ACBr fórum, página lida](https://www.projetoacbr.com.br/forum/topic/88644-rejei%C3%A7%C3%A3o-e0712-para-meepp-indtottrib-nunca-poder%C3%A1-ser-informado-como-resolver/).

## 1. Como TOTVS (Protheus/TSS, RM, Datasul, Logix), Senior, Sankhya e outros parametrizam o totTrib e mapeiam pTotTribSN x pTotTrib/vTotTrib

### Takeaway
Os ERPs que documentam o tema convergem num desenho: um **percentual do Simples cadastrado por empresa/filial** gera `pTotTribSN` para ME/EPP (`opSimpNac = 3`). A **tabela IBPT**, ligada por NCM/NBS/LC 116 do item, gera `pTotTrib`/`vTotTrib` por ente para o regime normal. Quando o percentual não está preenchido, o sistema cai em `indTotTrib = 0`. A Senior pede a alíquota *efetiva*, e a TOTVS RM e a Logix não dizem qual alíquota usar. Não achei documentação pública da Sankhya nem da Datasul sobre o tema.

### Cited Findings

**Senior (Senior X / ERP) — página lida, documentação oficial**
- `pTotTribSN` é descrita como "Percentual aproximado do total de tributos referente à alíquota do Simples Nacional (%)" e "deve ser preenchida quando o prestador for optante pelo Simples Nacional, enquadrado como ME/EPP (opSimpNac = 3)" — [Senior, NFS-e na Reforma Tributária](https://documentacao.senior.com.br/seniorxplatform/manual-do-usuario/erp/mercado/faturamento/nota-servico-reforma.htm)
- Onde configura o percentual do Simples: "Cadastros > Impostos > Tabelas padrões > Alíquotas para Simples Nacional". A regra diz: "O percentual informado deve corresponder à alíquota efetiva do Simples Nacional da empresa", e o texto acrescenta: "Recomenda-se verificar junto à contabilidade qual é a alíquota efetiva aplicável" — [Senior](https://documentacao.senior.com.br/seniorxplatform/manual-do-usuario/erp/mercado/faturamento/nota-servico-reforma.htm)
- `pTotTribFed/Est/Mun` "devem ser preenchidas quando o prestador não for optante pelo Simples Nacional ou MEI". Pelo regime normal, "Os percentuais serão informados conforme a tabela IBPT" quando o parâmetro da filial "Discriminar valor aproximado dos impostos nos documentos fiscais de venda a consumidor" (em "Definições Fiscais no cadastro da filial") está em "Sim" — [Senior](https://documentacao.senior.com.br/seniorxplatform/manual-do-usuario/erp/mercado/faturamento/nota-servico-reforma.htm)
- `indTotTrib`: "será gerada com valor 0 para empresas do regime normal" quando aquele parâmetro está em "Não". "Caso contrário, a tag não será gerada" — [Senior](https://documentacao.senior.com.br/seniorxplatform/manual-do-usuario/erp/mercado/faturamento/nota-servico-reforma.htm)
- Indicadores de `opSimpNac` usados pela Senior: "1 – Não optante", "2 – Optante – Microempreendedor Individual (MEI)" e "3 – Optante – Microempresa ou Empresa de Pequeno Porte (ME/EPP)". A página não diz qual opção de `totTrib` o MEI usa e não cita os códigos E0710/E0712/E0713 — [Senior](https://documentacao.senior.com.br/seniorxplatform/manual-do-usuario/erp/mercado/faturamento/nota-servico-reforma.htm)
- Tabela IBPT na Senior: os campos de importação são "Código", "Exceção", "Tipo" (0 = NCM, 1 = NBS, 2 = LC 116/2003), "Descrição", "Nacional federal", "Importados federal", "Estadual", "Municipal", "Vigência início", "Vigência fim", "Chave", "Versão" e "Fonte". A busca segue a ordem NCM → NBS → LC 116 do item e vale também para a NFS-e. A carga é manual (27 CSVs, um por UF, separados por ";" e em ISO-8859-1) ou automática em "Cadastros > Empresas > Detalhes da empresa > Fiscais > Tabela IBPT", com CNPJ, Token e UF, verificada todo domingo. Uma tabela com vigência vencida continua sendo usada "para não interromper o faturamento". A página não traz regra específica para o Simples Nacional — [Senior, Tabela IBPT](https://documentacao.senior.com.br/seniorxplatform/manual-do-usuario/erp/impostos/tabelas-padroes/tabela-ibpt.htm)

**TOTVS Linha Logix — trecho indexado (TDN e Central de Atendimento)**
- `pTotTribSN` vem do parâmetro `perc_simples_nacional_nfse` ("Percentual do total de tributos da alíquota do Simples Nacional"), configurado no LOG00086 (Faturamento > Nota Fiscal Eletrônica). Segundo o texto, ele "influencia na geração da TAG pTotTribSN" e, "dependendo do seu cenário, este parâmetro deve ficar nulo". Quem cria o parâmetro é o conversor `vdp02774`. O parâmetro `optante_simple_nacional` influencia `opSimpNac` e `indTotTrib` — [TDN Logix DMANFATMANUT-1469 DT NFSe nacional](https://tdn.totvs.com/display/public/LLOG/DMANFATMANUT-1469+DT+NFSe+nacional); [TDN Logix OBF5000 campos layout nacional](https://tdn.totvs.com/display/public/LLOG/DMANFATMANUT-1469+OBF5000+campos+layout+nacional); [Central TOTVS Logix layout nacional](https://centraldeatendimento.totvs.com/hc/pt-br/articles/36387487657751-Cross-Segmentos-Linha-Logix-NFSE-Layout-do-provedor-Nacional-da-NFSE)
- A documentação exige o TSS atualizado (RPO, schemas e o arquivo `tssNewNfse.JSON`) — [TDN Logix](https://tdn.totvs.com/display/public/LLOG/DMANFATMANUT-1469+DT+NFSe+nacional)

**TOTVS Linha RM (Backoffice) — trecho indexado**
- Artigo sobre a rejeição E0713. Se a filial é optante do Simples e "o percentual aproximado de tributos do Simples Nacional estiver preenchido, o sistema irá gerar automaticamente o Grupo pTotTribSN com a alíquota informada". Se o percentual estiver zerado ou não configurado, o sistema não gera os grupos e envia apenas `indTotTrib = 0` — [Central TOTVS RM, E0713](https://centraldeatendimento.totvs.com/hc/pt-br/articles/38214280530071-Cross-Segmentos-TOTVS-Backoffice-Linha-RM-Doc-Eletr%C3%B4nicos-E0713-Para-Nao-Optante-o-indicador-de-informacao-de-valor-total-de-tributos-e-o-valor-percentual-aproximado-do-total-dos-tributos-da-aliquota-do-Simples-Nacional)
- Há uma página TDN "Parâmetros do Processo da NFS-e" da Linha RM, mas o conteúdo dela não pôde ser lido — [TDN RM](https://tdn.totvs.com/pages/releaseview.action?pageId=422545784)

**TOTVS Protheus / TSS — trecho indexado**
- Lei da Transparência no Protheus (anterior à NFS-e nacional, ainda vigente): a tabela `CLK` é o cadastro IBPT, e `CGA` (Carga Tributária) e `CGB` (Percentuais de Tributo) formam o modelo novo. O parâmetro `MV_FISCTRB` define a origem: "1- O Sistema utilizará o processamento legado, tabela IBPT; 2- O Sistema utilizará as tabelas criadas através desta implementação (CGA/CGB) e as alíquotas do documento fiscal (FISA070)". `MV_ENTETRB` "Indica se os percentuais da Lei 12.741 serão apresentados por ente de tributação (Federal/Estadual ou Municipal)". `MV_CRGTRIB` "Define se deverá ser apresentada a mensagem da Carga Tributária - Lei da Transparência para NFSe". Na NFS-e pelo processamento legado, o cálculo usa a tabela `CG9`, conforme o boletim `FIS_BT_Cadastro_IBPT_LC116_BRA.pdf`. A configuração típica é `MV_FISCTRB = 1` e `MV_ENTETRB = .T.` — [TDN Protheus, IBPT carga tributária Lei 12.741](https://tdn.totvs.com/pages/releaseview.action?pageId=699816286); [TDN DOC0011 Lei da Transparência](https://tdn.totvs.com/pages/releaseview.action?pageId=145365032); [User Function, Lei 12.741 no Protheus](https://userfunction.com.br/materiais/sigafat/lei-de-transparencia-no-protheus/)
- `MV_NFSENAC` define o modelo de transmissão da NFS-e (1 = prefeitura, 2 = nacional) e é criado ao abrir a rotina FISA022 — [trecho indexado, busca sobre TSS/Protheus](https://www.wipsolutionsbr.com/blog/nfse-nacional-protheus)
- Um material de consultoria descreve, no TSS, `pTotTribSN` como o "percentual total pago por empresas do Simples Nacional" e `pTotTrib` como estimativa para o regime normal. O fonte `TSSnfsexmlenv.prw` deve ter data igual ou posterior a 27/01/2026 — [Mastersiga KB, TSS Guarujá](https://mastersiga.tomticket.com/kb/totvs-sped-service-tss/-adequacao-da-rtc-no-tss-para-nfs-e-de-guaruja-sp-com-provedor-gissonline-2-04rt)
- Há uma página "Layout da NFS-e Nacional - TSS" no TDN de homologação, mas o conteúdo não pôde ser lido — [TDN TSS](https://tdn-homolog.totvs.com/display/public/TSS/Layout+da+NFS-e+Nacional)

**Outros sistemas (mercado PME, para comparação)**
- Nibo: campo "Alíquota do Simples Nacional", em Configurações → NFS-e → perfil de serviço → "Detalhes da emissão" → "Tributos aproximados". A orientação é: "informe a alíquota efetiva apurada no PGDAS-D, em percentual (%)". A opção só aparece para emissão pelo Portal Nacional com certificado e com "Optante pelo Simples" ligado. Fora disso aparecem apenas os campos detalhados por ente. Nada sobre MEI — [Nibo, página lida](https://ajuda.nibo.com.br/pt-BR/articles/16239453-como-informar-a-aliquota-do-simples-nacional-no-perfil-de-servico)
- vhsys: campo "Percentual total de tributos do Simples Nacional" = `pTotTribSN`. A ajuda reproduz as três opções do Emissor Nacional: "1 - Preencher os valores monetários em cada NFS-e emitida"; "2 - Configurar os valores percentuais correspondentes"; "3 - Informar a alíquota do Simples". Para ME/EPP o campo "normalmente é preenchido com o número 3". Para a rejeição "Para ME/EPP somente um dos 3 poderá ser informado", a correção indicada é "preencher um valor diferente de "0"". A ajuda também sugere um fallback: "existem casos onde essa TAG não existe no XML, então preencha com 2,00" — [vhsys, página lida](https://ajuda.vhsys.com.br/categorias/servicos/nota-fiscal-de-servico-nacional)
- ACBr (componente usado por muitos ERPs nacionais): gera, nesta ordem, `vTotTrib` se > 0, `pTotTrib` se > 0, `pTotTribSN` se > 0 e, se nenhum deles foi gerado, `indTotTrib` — [ACBr fórum, página lida](https://www.projetoacbr.com.br/forum/topic/88644-rejei%C3%A7%C3%A3o-e0712-para-meepp-indtottrib-nunca-poder%C3%A1-ser-informado-como-resolver/)
- Manual prático do DF (Emissor Nacional): para optante do SN, o campo "Percentual Tot. Tributos - SN*" é exibido "no lugar dos campos Federal, Estadual e Municipal" — [trecho indexado, Manual prático NFS-e DF](https://economia.df.gov.br/documents/d/seec/manual-pratico-de-preenchimento-nota-fiscal-modelo-nacional-df)

### Inferences
- O padrão de mercado é: percentual do Simples no cadastro da empresa/filial (não no produto, na TES ou na natureza) → `pTotTribSN`, e IBPT por item → `pTotTrib`/`vTotTrib` por ente. Quando falta o percentual, o fallback para `indTotTrib = 0` é exatamente o que gera a E0712 para ME/EPP (ver seção 4).
- No Protheus, a infraestrutura de Lei 12.741 é a mesma da NF-e (CLK/CG9/CGA/CGB). Não achei um parâmetro `MV_` público dedicado ao percentual do `pTotTribSN`, que provavelmente fica nas rotinas do TSS/FISA022 ou no cadastro da filial (não confirmado).
- A Senior é o único ERP corporativo com documentação pública que pede explicitamente a "alíquota efetiva". TOTVS RM e Logix só pedem "o percentual" e não dizem qual.

### Gaps
- **Sankhya:** nenhuma página pública de ajuda sobre `pTotTribSN`/NFS-e nacional e tributos aproximados apareceu nas buscas.
- **TOTVS Datasul:** nada encontrado.
- **TOTVS Protheus:** não achei o nome exato do campo ou parâmetro que alimenta `pTotTribSN` no TSS/Protheus. As páginas do TDN bloquearam a leitura.
- **TOTVS RM:** o nome exato do campo (tela/menu) do "percentual aproximado de tributos do Simples Nacional" não aparece no trecho indexado.
- Os valores padrão para MEI e ME/EPP só estão documentados de forma indireta. Senior, RM e Logix não dizem explicitamente "MEI envia indTotTrib = 0", embora esse seja o efeito do fallback.

## 2. Tabela IBPT para serviços (NBS / item LC 116): funcionamento, público, atualização, licença e mapeamento no XML

### Takeaway
A tabela IBPT "De Olho no Imposto" traz, por código NCM, NBS ou item da LC 116, percentuais médios separados por ente (federal nacional, federal importado, estadual, municipal). Ela é gratuita mediante cadastro por CNPJ e token, e é atualizada por versões com vigência curta (a versão 26.2.D vale de 17/11/2026 a 31/12/2026). Por desenho, ela alimenta `pTotTrib` (ou `vTotTrib`, multiplicando pelo valor) por ente. A própria FAQ do IBPT admite que o Simples use a sua alíquota no lugar da tabela, com base no art. 9º do Decreto 8.264/2014.

### Cited Findings
- Decreto 8.264/2014, art. 2º: a informação "constará de três resultados segregados para cada ente tributante". Art. 5º: os cálculos são feitos "por instituição de âmbito nacional reconhecidamente idônea" e "poderão ser elaborados com médias estimadas dos diversos tributos e baseados nas tabelas da Nomenclatura Comum do Mercosul - NCM e da Nomenclatura Brasileira de Serviços - NBS" — [Planalto, Decreto 8.264/2014](https://www.planalto.gov.br/ccivil_03/_ato2011-2014/2014/decreto/d8264.htm)
- FAQ do IBPT sobre o Simples. A uma das perguntas, o IBPT responde: "Sim. Desde que acrescida de percentual ou valor nominal estimado a título de IPI [...]", ou seja, a ME/EPP pode informar só a alíquota do Simples. Para o caso sem esse acréscimo, a resposta é: "Sim, deve informar a alíquota que está na Tabela IBPT do IBPT." O IBPT afirma também que "as alíquotas são as mesmas para todos os regimes tributários" — [FAQ De Olho no Imposto, página lida](https://deolhonoimposto.ibpt.org.br/Site/Faq)
- Quando o sistema não consegue parametrizar, o IBPT orienta usar médias "segregadas por ente tributante (municipais, estaduais e federais)". Em serviços: "Sempre que o cliente do serviço for o consumidor final deve ser destacado o imposto no documento fiscal" — [FAQ IBPT](https://deolhonoimposto.ibpt.org.br/Site/Faq)
- Versão vigente segundo a FAQ: "Versão 26.2.D", com vigência "de 17/11/2026 até 31/12/2026". O IBPT recomenda integrar por API: "Integre o seu sistema à API De Olho no Imposto e não se preocupe mais com as atualizações da tabela" — [FAQ IBPT](https://deolhonoimposto.ibpt.org.br/Site/Faq)
- Versões anteriores tiveram vigência curta. Exemplo: a 26.2.B valeu de 20/09/2026 a 31/10/2026 — [User Function, IBPT 26.2.B](https://userfunction.com.br/sigafat/ibpt-26-2-b-atualize-o-protheus/). A Senior sugere lembretes a cada ~2 meses — [Senior Tabela IBPT](https://documentacao.senior.com.br/seniorxplatform/manual-do-usuario/erp/impostos/tabelas-padroes/tabela-ibpt.htm). Já a Alterdata fala em nova tabela "a cada seis meses" — [Alterdata, trecho indexado](https://ajuda.alterdata.com.br/prosofterp/e879-atualizar-tabela-ibpt-149128516.html). A periodicidade divergente nas fontes de ERP reflete documentação desatualizada. A vigência real é a da versão publicada.
- Estrutura do arquivo: há campo "Tipo" (0 = NCM, 1 = NBS, 2 = LC 116/2003), os percentuais "Nacional federal", "Importados federal", "Estadual" e "Municipal", vigência, "Chave", "Versão" e "Fonte". São 27 arquivos, um por UF, porque o estadual varia com a UF do emitente — [Senior Tabela IBPT](https://documentacao.senior.com.br/seniorxplatform/manual-do-usuario/erp/impostos/tabelas-padroes/tabela-ibpt.htm)
- Acesso: cadastro com o CNPJ no portal De Olho no Imposto e token para a API. Para pequenas empresas há uma "opção gratuita com acesso limitado" — [Serasa Experian, trecho indexado](https://www.serasaexperian.com.br/conteudos/ibpt-e-a-lei-da-transparencia-fiscal/). Uma matéria de 2016 descreve a solução como gratuita — [contadores.cnt.br 2016](https://contadores.cnt.br/projetos/34/noticias/tecnicas/2016/07/04/empresarios-ja-podem-baixar-a-nova-tabela-de-olho-no-imposto.html). O Omie importa a tabela de serviços por token copiado da área da empresa no portal — [Omie, trecho indexado](https://ajuda.omie.com.br/pt-BR/articles/499060-importando-a-tabela-do-ibpt-servicos-e-nfs-e)
- Há uma redistribuição da tabela em JSON via CDN, mantida pela NFE.io — [GitHub nfe/ibpt](https://github.com/nfe/ibpt)
- Mapeamento no XML: na Senior, o IBPT gera `pTotTribFed/Est/Mun` na NFS-e do regime normal e `vTotTrib` na NF-e — [Senior NFS-e](https://documentacao.senior.com.br/seniorxplatform/manual-do-usuario/erp/mercado/faturamento/nota-servico-reforma.htm); [Senior Tabela IBPT](https://documentacao.senior.com.br/seniorxplatform/manual-do-usuario/erp/impostos/tabelas-padroes/tabela-ibpt.htm). No Protheus, `MV_ENTETRB` controla a apresentação por ente — [TDN Protheus](https://tdn.totvs.com/pages/releaseview.action?pageId=699816286)

### Inferences
- A tabela IBPT é feita para quem segrega por ente. Ela casa naturalmente com `pTotTrib` (percentuais) ou `vTotTrib` (percentual × base) e não com `pTotTribSN`, que é um percentual único sem segregação.
- Uma ME/EPP do Simples **pode** usar a tabela IBPT, enviando `pTotTrib` ou `vTotTrib`. A regra E0712 aceita qualquer um dos três grupos de valor para ME/EPP. O resultado, porém, reflete a carga média de mercado (regime normal ponderado), não a do Simples. Para serviços, os percentuais IBPT costumam ser bem maiores que a alíquota do Simples das faixas iniciais. Isso é inferência: não levantei números da tabela de serviços.
- Usar IBPT obriga a manter NBS ou item LC 116 por serviço, além do token e da renovação da vigência. A alternativa `pTotTribSN` exige só um número por empresa e por período.

### Gaps
- Não encontrei página oficial do IBPT com preços, limites do plano gratuito ou termos de licença da API/tabela. A FAQ lida não trata disso.
- Não levantei os percentuais da tabela IBPT para os itens da LC 116 mais comuns em PMEs de serviços. Seria preciso baixar a tabela com cadastro.
- O IBPT não publica metodologia específica para empresas do Simples. A FAQ diz apenas que as alíquotas "são as mesmas para todos os regimes".

## 3. A alíquota efetiva do Simples é o padrão de mercado para pTotTribSN? O que dizem a orientação oficial e a contábil

### Takeaway
Há **conflito real**. Na prática do mercado (Senior, Nibo, Conube, respostas no Fórum Contábeis), prevalece a **alíquota efetiva** (art. 18, §1º-A, LC 123/2006, a partir do RBT12). Já as fontes ligadas ao governo (FAQ do Portal Nacional NFS-e v1.3/v1.4, segundo trechos indexados, e o Guia do Emissor Público Nacional Web v1.2.1, conforme citado por terceiros) pedem a **alíquota nominal** da faixa vigente. O art. 9º do Decreto 8.264/2014 fala em "alíquota a que se encontram sujeitas", sem qualificar. Para MEI, a orientação oficial é "não informar".

### Cited Findings
- Decreto 8.264/2014, art. 9º: a ME/EPP optante do Simples "poderão informar apenas a alíquota a que se encontram sujeitas [...] desde que acrescida de percentual ou valor nominal estimado a título de IPI, substituição tributária" (e incidência monofásica). Art. 8º: o disposto "é facultativo para o Microempreendedor Individual - MEI" — [Planalto, Decreto 8.264/2014, página lida](https://www.planalto.gov.br/ccivil_03/_ato2011-2014/2014/decreto/d8264.htm)
- FAQ oficial do Portal Nacional NFS-e (v1.3, 06/11/2026, e v1.4, 18/11/2026), **trecho indexado, PDF não lido**. Segundo os trechos, o campo "não apura o imposto a pagar no mês; ele apenas estima, para fins informativos ao consumidor" o valor da Lei 12.741 e do art. 9º do Decreto 8.264. O sistema pede a alíquota **nominal**, porque a efetiva depende do RBT12 e só fica disponível com defasagem. A instrução é identificar o Anexo (III ou V conforme o Fator R) e a faixa e "informe a alíquota nominal inicial correspondente àquela faixa". Para o MEI: deixar configurado "Não informar nenhum valor estimado para os Tributos (Decreto 8.264/2014)" — [FAQ NFS-e v1.3](https://www.gov.br/nfse/pt-br/perguntas-frequentes/perguntas-frequentes-nfs-e-v1-3-20261106.pdf); [FAQ NFS-e v1.4](https://www.gov.br/nfse/pt-br/perguntas-frequentes/perguntas-frequentes-nfs-e-v1-4-20261118.pdf). **Atenção:** os dois PDFs deram 404 na leitura direta. Esse conteúdo vem de resumos de buscador e precisa ser conferido no documento antes de virar regra.
- O repositório aliquota-sn diz que a alíquota **nominal** é "o valor que vai no campo “Alíquota no Simples Nacional”" e cita o Guia do Emissor Público Nacional Web da NFS-e (v1.2.1, pp. 82 e 84), que pede "a alíquota nominal a qual está sujeita". O README também afirma: "A alíquota nominal é a da faixa, antes de qualquer adicional de IPI, ST ou monofásico embutido no preço" — [GitHub silvioalbqrq/aliquota-sn, página lida](https://github.com/silvioalbqrq/aliquota-sn)
- A mesma fonte traz a fórmula da efetiva (art. 18, §1º-A, LC 123/2006): "(RBT12 × alíquota nominal − parcela a deduzir) ÷ RBT12", e a parcela de ISS: `efetiva × % do ISS na partilha`. No Anexo IV, a CPP é recolhida fora do DAS — [GitHub aliquota-sn](https://github.com/silvioalbqrq/aliquota-sn)
- MEI: a página sobre o Decreto 8.264 atribui à FAQ do Portal Nacional a orientação de marcar "Não informar nenhum valor estimado para os Tributos (Decreto 8.264/2014)", porque o MEI paga valor fixo no DAS e não tem alíquota por nota — [Aprova, página lida](https://aprova.com.br/blog/decreto-8264-2014-transparencia-tributaria)
- Posições a favor da **efetiva**:
  - Senior: "deve corresponder à alíquota efetiva do Simples Nacional da empresa" — [Senior](https://documentacao.senior.com.br/seniorxplatform/manual-do-usuario/erp/mercado/faturamento/nota-servico-reforma.htm)
  - Nibo: "alíquota efetiva apurada no PGDAS-D" — [Nibo](https://ajuda.nibo.com.br/pt-BR/articles/16239453-como-informar-a-aliquota-do-simples-nacional-no-perfil-de-servico)
  - Conube: "alíquota efetiva do mês, e não a alíquota nominal da tabela" — [Conube, trecho indexado](https://conube.com.br/blog/o-que-e-simples-nacional/)
  - NotaGuard: "alíquota efetiva do Simples DA SUA EMPRESA" — [NotaGuard, trecho indexado](https://notaguard.com.br/desenvolvedores/api-emissao#description/vis%C3%A3o-geral)
- Fórum Contábeis, thread de 06/01/2026. Jorge Alberto (20/01/2026) defende a efetiva, porque a nominal sem a parcela a deduzir não mostra a carga real ("essa é usada para calcular o DAS, não necessariamente para fins de transparência na nota"). Ele reconhece que "não há, até aqui, uma regra legal clara publicada que dite explicitamente se deve ser nominal ou efetiva" e que "Não há ainda uma instrução vinculante da Receita Federal". A suporte do Emissor e a fiscal do RJ não responderam à autora da pergunta — [Fórum Contábeis 411969, página lida](https://www.contabeis.com.br/forum/tributos-federais/411969/emissor-nacional-de-nfs-e-aliquota-do-simples-nacional/)
- Fórum Contábeis, thread de 04/02/2026. O contador João H Jr (11/02/2026) responde: "Efetiva, calculada com base na RB dos 12 meses anteriores". Ele lembra que a dispensa de detalhe por nota (cartaz/aviso ao consumidor) "Não sendo possível essa opção para empresas B2B, a NFSe deve conter essa informação". Na mesma thread, o suporte do Emissor e a fiscal de SP também não responderam — [Fórum Contábeis 412631, página lida](https://www.contabeis.com.br/forum/tributos-estaduais-municipais/412631/emissor-nacional-de-nfs-e-valor-percentual-aproximado-do-total-dos-tributos-da-aliquota-do-sn/)

### Inferences
- Até o fim de 2026, o mercado de software e boa parte dos contadores tratam `pTotTribSN` como a **alíquota efetiva** (do último PGDAS-D ou calculada pelo RBT12). Só a FAQ oficial (v1.3/v1.4, de novembro de 2026) e o Guia do Emissor apontam para a **nominal da faixa**. Como a FAQ é posterior à maioria das orientações de mercado (janeiro e fevereiro de 2026), é provável que parte dos ERPs ainda não tenha se alinhado a ela.
- Na prática, as duas leituras passam pela validação do schema: o campo aceita qualquer decimal de 2 casas, e nenhuma regra E07xx compara o valor com o PGDAS. A escolha é de conformidade e transparência, não de rejeição.
- A "alíquota nominal do DAS" (6%, 11,2%, 13,5%...) superestima a carga em qualquer faixa acima da 1ª. A efetiva tem defasagem de um mês e muda todo mês. A nominal é estável por faixa e mais simples de automatizar.
- A orientação oficial para MEI ("não informar", que no XML vira `indTotTrib`) bate com a regra E0710, que proíbe `pTotTribSN` para MEI.

### Gaps
- Não consegui ler o texto integral das FAQs v1.3/v1.4 do Portal Nacional NFS-e (404 na leitura direta). O número da pergunta e a redação exata da resposta "nominal" precisam ser conferidos.
- Não achei manifestação do CFC ou de um CRC sobre `pTotTribSN`.
- Não achei artigo do Portal Contábeis (notícia, não fórum) específico sobre o campo.

## 4. Armadilhas e rejeições (E0710, E0712, E0713) relatadas após a obrigatoriedade das ME/EPP

### Takeaway
As três rejeições dependem do `opSimpNac` do emitente **na data de competência**, conferido no cadastro do Simples:
- **E0710 (MEI):** `pTotTribSN` é proibido.
- **E0712 (ME/EPP):** `indTotTrib` é proibido, então ME/EPP precisa enviar um dos três grupos de valor.
- **E0713 (Não optante):** `indTotTrib` e `pTotTribSN` são proibidos.

O erro mais comum é o ERP cair no fallback `indTotTrib = 0` (ou enviar `pTotTribSN = 0`) quando falta o percentual do Simples no cadastro.

### Cited Findings
- Regras indexadas pelo Buscador NCM a partir do leiaute (Anexo VI v1.04.02, NT 009, produção restrita desde 20/10/2026):
  - E0713: "Se a situação do emitente da DPS perante o Simples Nacional na data de competência informada for Não Optante [...] indTotTrib e pTotTribSN nunca poderá ser informado."
  - E0710: "Se a situação do emitente da DPS perante o Simples Nacional na data de competência informada for MEI [...] o choice pTotTribSN nunca poderá ser informado."
  - Formato de `pTotTribSN`: TSDec2V2, regex `0|0\.[0-9]{2}|[1-9]{1}[0-9]{0,1}(\.[0-9]{2})?`, o que limita o valor a no máximo 99,99.
  - [Buscador NCM pTotTribSN, página lida](https://buscadorncm.com.br/nfse/tags-xml/ptottribsn)
- E0712, texto do leiaute citado no ACBr: "Para ME/EPP indTotTrib nunca poderá ser informado." O post é de 26/12/2025 e se refere à planilha de regras de 16/12/2025. A solução é preencher `vTotTrib`, `pTotTrib` ou `pTotTribSN` com valor > 0 — [ACBr fórum, página lida](https://www.projetoacbr.com.br/forum/topic/88644-rejei%C3%A7%C3%A3o-e0712-para-meepp-indtottrib-nunca-poder%C3%A1-ser-informado-como-resolver/)
- A TecnoSpeed e o vhsys usam outra redação para a mesma família de rejeição: "Para ME/EPP somente um dos grupos vTotTrib, pTotTrib ou pTotTribSN pode ser informado" (no artigo da TecnoSpeed, com provedor ISSNET Online 3.0). A correção do vhsys é informar valor diferente de 0 no percentual do Simples — [TecnoSpeed, título indexado](https://atendimento.tecnospeed.com.br/hc/pt-br/articles/43191199309591-NFS-e-Como-resolver-a-rejei%C3%A7%C3%A3o-E0712-Para-ME-EPP-somente-um-dos-grupos-vTotTrib-pTotTrib-ou-pTotTribSN-pode-ser-informado-ISSNETONLINE30); [vhsys](https://ajuda.vhsys.com.br/categorias/servicos/nota-fiscal-de-servico-nacional). O texto da mensagem varia conforme a versão do leiaute ou o provedor.
- TOTVS RM: o artigo sobre E0713 (filial não optante enviando `indTotTrib`/`pTotTribSN`) mostra a lógica de geração descrita na seção 1. Com percentual zerado, sai só `indTotTrib = 0`, o que é inválido para ME/EPP (E0712) e para não optante (E0713) — [Central TOTVS RM](https://centraldeatendimento.totvs.com/hc/pt-br/articles/38214280530071-Cross-Segmentos-TOTVS-Backoffice-Linha-RM-Doc-Eletr%C3%B4nicos-E0713-Para-Nao-Optante-o-indicador-de-informacao-de-valor-total-de-tributos-e-o-valor-percentual-aproximado-do-total-dos-tributos-da-aliquota-do-Simples-Nacional)
- Desenvolvedores de emissores open source relatam ter corrigido justamente o fallback: o construtor gerava `indTotTrib` quando não havia percentual e passou a gerar `pTotTribSN` (em um caso, com valor 0) para ME/EPP — [trecho indexado, PR edusouza/nfse-emissor-go #17](https://github.com/edusouza/nfse-emissor-go/pull/17). Outra issue registra um "0 provisório" no campo — [GitHub sakura-system-ace #866, título indexado](https://github.com/sakura-corp/sakura-system-ace/issues/866)
- DANFSe: há uma issue no repositório da Receita Federal de que o gerador de DANFSe ignorava `pTotTribSN = 6.00` e imprimia totais zerados — [GitHub ReceitaFederal/calculadora-rtc-gerador-danfse #3, trecho indexado](https://github.com/ReceitaFederal/calculadora-rtc-gerador-danfse/issues/3). Relato semelhante no ACBr, mais antigo — [ACBr fórum 75962, trecho indexado](https://www.projetoacbr.com.br/forum/topic/75962-existe-algum-danfse-que-tem-o-valor-desse-campo-servicovalorestottribptottribsn/)
- Obrigatoriedade: ME/EPP do Simples prestadoras de serviço devem emitir NFS-e no padrão nacional a partir de 1º/11/2026, segundo a Conta Azul, com base na Resolução CGSN 191/2026 (não conferido na fonte primária) — [Conta Azul, trecho indexado](https://contaazul.com/blog/nfse-padrao-nacional/)
- Nos fóruns, contadores relatam que o suporte do Emissor Nacional e os plantões fiscais de SP e RJ não deram resposta sobre qual alíquota usar — [Fórum Contábeis 411969](https://www.contabeis.com.br/forum/tributos-federais/411969/emissor-nacional-de-nfs-e-aliquota-do-simples-nacional/); [Fórum Contábeis 412631](https://www.contabeis.com.br/forum/tributos-estaduais-municipais/412631/emissor-nacional-de-nfs-e-valor-percentual-aproximado-do-total-dos-tributos-da-aliquota-do-sn/)

### Inferences
- As armadilhas típicas são:
  1. ME/EPP sem percentual cadastrado → `indTotTrib` → E0712.
  2. Empresa que saiu do Simples (ou MEI desenquadrado) e continua com percentual SN → E0713/E0710.
  3. `opSimpNac` do ERP diferente da situação real no cadastro do Simples na **data de competência**. A validação é feita pela situação cadastral, não pelo que o ERP declara.
  4. `pTotTribSN = 0`: passa no regex, mas é semanticamente errado. Alguns ERPs não geram o grupo com 0 e caem no item 1.
  5. Workarounds fixos como "2,00" (vhsys) sem relação com a carga real.
- Para um emissor próprio, a regra segura é derivar o *choice* do `opSimpNac` efetivo:
  - MEI → `indTotTrib = 0`;
  - ME/EPP → `pTotTribSN > 0` (ou `pTotTrib`/`vTotTrib`, se usar IBPT);
  - Não optante → `pTotTrib`/`vTotTrib`.
- Também convém bloquear a emissão de ME/EPP sem percentual configurado, em vez de mandar 0 ou `indTotTrib`.

### Gaps
- Não consegui ler o artigo da TecnoSpeed (403) nem o texto integral do artigo TOTVS RM. O texto oficial atualizado da E0712 (indTotTrib proibido x "somente um dos grupos") precisa ser conferido na planilha de regras vigente do Anexo I.
- Não encontrei tópicos do TDN/fórum TOTVS com relatos de usuários específicos de dezembro de 2026. O TDN não pôde ser lido.

## 5. Comparação dos métodos de cálculo usados no mercado

### Takeaway
São quatro métodos:
- **IBPT por NBS/LC 116 → `pTotTrib`/`vTotTrib` por ente:** o "padrão Lei 12.741" do regime normal, aceito também para ME/EPP, mas que não reflete a carga do Simples.
- **Alíquota efetiva do Simples → `pTotTribSN`:** o padrão de fato nos ERPs e contadores, aderente à carga real, mas com defasagem mensal.
- **Alíquota nominal da faixa (DAS) → `pTotTribSN`:** o que a FAQ oficial de novembro de 2026 parece pedir, estável e simples, mas que superestima a carga.
- **"Não informar" (`indTotTrib = 0`):** válido só para MEI.

### Cited Findings
- IBPT: médias por ente (federal nacional/importado, estadual por UF, municipal), por código NCM, NBS ou LC 116, com vigência curta e cadastro com token, segregadas conforme o art. 2º do Decreto 8.264 — [Senior Tabela IBPT](https://documentacao.senior.com.br/seniorxplatform/manual-do-usuario/erp/impostos/tabelas-padroes/tabela-ibpt.htm); [Decreto 8.264](https://www.planalto.gov.br/ccivil_03/_ato2011-2014/2014/decreto/d8264.htm); [FAQ IBPT](https://deolhonoimposto.ibpt.org.br/Site/Faq)
- Alíquota do regime para ME/EPP (art. 9º do Decreto 8.264), opcionalmente acrescida de IPI, ST ou monofásico estimados — [Decreto 8.264](https://www.planalto.gov.br/ccivil_03/_ato2011-2014/2014/decreto/d8264.htm); confirmado pela FAQ do IBPT — [FAQ IBPT](https://deolhonoimposto.ibpt.org.br/Site/Faq)
- Alíquota efetiva: (RBT12 × Aliq − PD) ÷ RBT12, conforme o art. 18, §1º-A da LC 123/2006, usando o último PGDAS-D ou o cálculo pelo RBT12 — [GitHub aliquota-sn](https://github.com/silvioalbqrq/aliquota-sn); [Nibo](https://ajuda.nibo.com.br/pt-BR/articles/16239453-como-informar-a-aliquota-do-simples-nacional-no-perfil-de-servico); [Senior](https://documentacao.senior.com.br/seniorxplatform/manual-do-usuario/erp/mercado/faturamento/nota-servico-reforma.htm)
- Alíquota nominal da faixa: pedida pelo Guia do Emissor (v1.2.1, pp. 82/84, segundo o aliquota-sn) e pela FAQ NFS-e v1.3/v1.4 (trecho indexado). É criticada nos fóruns porque, sem a parcela a deduzir, não mostra a carga real — [GitHub aliquota-sn](https://github.com/silvioalbqrq/aliquota-sn); [FAQ NFS-e v1.4](https://www.gov.br/nfse/pt-br/perguntas-frequentes/perguntas-frequentes-nfs-e-v1-4-20261118.pdf); [Fórum Contábeis 411969](https://www.contabeis.com.br/forum/tributos-federais/411969/emissor-nacional-de-nfs-e-aliquota-do-simples-nacional/)
- "Não informar": facultativo para MEI (art. 8º do Decreto 8.264), opção "Não informar nenhum valor estimado para os Tributos (Decreto 8.264/2014)" no Emissor Nacional. Proibido para ME/EPP (E0712) e para não optante (E0713) — [Decreto 8.264](https://www.planalto.gov.br/ccivil_03/_ato2011-2014/2014/decreto/d8264.htm); [Aprova](https://aprova.com.br/blog/decreto-8264-2014-transparencia-tributaria); [Buscador NCM](https://buscadorncm.com.br/nfse/tags-xml/ptottribsn); [ACBr](https://www.projetoacbr.com.br/forum/topic/88644-rejei%C3%A7%C3%A3o-e0712-para-meepp-indtottrib-nunca-poder%C3%A1-ser-informado-como-resolver/)

### Inferences
Quadro-resumo (inferido das fontes acima):

| Método | Tag | Regime | Prós | Contras |
|---|---|---|---|---|
| Tabela IBPT (NBS/LC 116) | `pTotTrib` (ou `vTotTrib` = % × base) | Normal; ME/EPP opcional | Segrega por ente; padrão histórico da Lei 12.741 | Exige NBS/LC 116 por serviço, token e renovação; não reflete a carga do Simples |
| Alíquota efetiva do Simples | `pTotTribSN` | ME/EPP | Carga real; mais usada por ERPs e contadores | Muda todo mês; defasagem; exige RBT12/PGDAS-D |
| Alíquota nominal da faixa | `pTotTribSN` | ME/EPP | Estável; aparentemente alinhada à FAQ oficial de nov/2026 | Superestima a carga acima da 1ª faixa |
| Não informar | `indTotTrib = 0` | Somente MEI | Simples; amparado no art. 8º | Rejeitado para ME/EPP (E0712) e não optante (E0713) |

- Nenhuma regra de validação confere o valor informado em `pTotTribSN`. A escolha entre efetiva e nominal é de política fiscal da empresa ou do contador, e o mais prudente para um produto é deixar o percentual configurável por empresa e por competência. Uma sugestão automática pela efetiva (ou pela nominal da faixa) com confirmação do contador seria inferência de produto, não norma.

### Gaps
- Não achei estudo comparando os valores IBPT de serviços com as alíquotas do Simples por anexo.
- Não há posição oficial definitiva verificada (texto integral da FAQ) sobre nominal x efetiva.
