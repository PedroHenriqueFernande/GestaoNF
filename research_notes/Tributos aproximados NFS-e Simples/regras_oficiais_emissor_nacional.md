# Tributos aproximados (Lei 12.741/2012) na NFS-e nacional: regras oficiais e Emissor Nacional para MEI e ME/EPP do Simples

Pesquisa feita em 08/12/2026. Os documentos oficiais foram baixados de gov.br/nfse e lidos na íntegra nos trechos pertinentes: as planilhas Anexo I de produção e de produção restrita, os guias do Emissor Web v1.3 e v1.4 (incluindo as capturas de tela) e a NT 009 v1.02. Os XSD v1.01 vêm da cópia que já está no repositório (`backend/src/fiscal/contracts/homologation-20261124/`).

Cronologia dos documentos:
- **Produção:** Anexo I v1.01 de 09/02/2026 e Guia Web v1.3 de 31/10/2026.
- **Produção restrita:** Anexo I v1.02 de 08/12/2026 (publicado hoje) e Guia Web v1.4 de 24/11/2026.

## 1. Texto oficial das regras E0710, E0712 e E0713 (e demais regras do totTrib) e o que a ME/EPP pode usar

### Takeaway
O grupo `totTrib` é obrigatório (1-1) e é um *choice*: a DPS precisa conter exatamente um destes quatro elementos: `vTotTrib`, `pTotTrib`, `indTotTrib` ou `pTotTribSN`.

As regras oficiais definem quem pode usar cada opção:
- **ME/EPP (opSimpNac=3):** não pode enviar `indTotTrib` (E0712). Pode usar `vTotTrib`, `pTotTrib` ou `pTotTribSN`.
- **MEI:** não pode enviar `pTotTribSN` (E0710).
- **Não optante:** não pode enviar `indTotTrib` nem `pTotTribSN` (E0713).

Por eliminação, só o MEI pode usar `indTotTrib=0`. A regra é a mesma em produção (v1.01) e em produção restrita (v1.02). Muda apenas a redação.

### Cited Findings

**Leiaute (aba "LEIAUTE DPS_NFS-e", linhas 324-334 em produção v1.01 e 355-365 em PR v1.02)**

Caminho no XML: `NFSe/infNFSe/DPS/infDPS/valores/trib/totTrib/`. O grupo `totTrib` tem tipo G e ocorrência 1-1, com a descrição "Grupo de informações para totais aproximados dos tributos relacionados ao serviço prestado". Em produção v1.01, a observação diz: "Os campos totalizadores deste grupo serão reavaliados em novas versões do layout proposto." — [Anexo I produção v1.01](https://www.gov.br/nfse/pt-br/biblioteca/documentacao-tecnica/documentacao-atual/anexo-i-sefin-adn-dps-nfse-snnfse-v1.01-20260209.xlsx)

Elementos do grupo:
- **`vTotTrib` (CG, 1-1):** "Valor monetário total aproximado dos tributos, em conformidade com o artigo 1o da Lei no 12.741/2012". Tem os filhos `vTotTribFed`, `vTotTribEst` e `vTotTribMun` (E, N, 1-1, 1-15V2), que trazem os valores federais, estaduais e municipais em R$. — [Anexo I produção v1.01](https://www.gov.br/nfse/pt-br/biblioteca/documentacao-tecnica/documentacao-atual/anexo-i-sefin-adn-dps-nfse-snnfse-v1.01-20260209.xlsx)
- **`pTotTrib` (CG, 1-1):** "Valor percentual total aproximado dos tributos, em conformidade com o artigo 1o da Lei no 12.741/2012". Tem os filhos `pTotTribFed`, `pTotTribEst` e `pTotTribMun` (E, N, 1-1, 1-2V2), em %. — [Anexo I produção v1.01](https://www.gov.br/nfse/pt-br/biblioteca/documentacao-tecnica/documentacao-atual/anexo-i-sefin-adn-dps-nfse-snnfse-v1.01-20260209.xlsx)
- **`indTotTrib` (CE, N, 1-1, tamanho 1):** "Indicador de informação de valor total de tributos. Se informado indica que o emitente opta por não informar nenhum valor estimado para os Tributos (Decreto 8.264/2014). 0 - Não;". No XSD, o tipo `TSTipoIndTotTrib` aceita somente o valor "0". — Anexo I v1.01/v1.02; `tiposSimples_v1.01.xsd` (cópia local no repositório)
- **`pTotTribSN` (CE, N, 1-1, 1-2V2):** "Valor percentual aproximado do total dos tributos da alíquota do Simples Nacional (%)." No XSD, o tipo é `TSDec2V2`. — [Anexo I PR v1.02](https://www.gov.br/nfse/pt-br/biblioteca/documentacao-tecnica/producao-restrita/anexo_i-sefin_adn-dps_nfse-snnfse_prodrest-v1-02-20261208.xlsx)

No XSD v1.01 (`TCTribTotal` em `tiposComplexos_v1.01.xsd`), os quatro elementos estão num único `<xs:choice>`. Por isso a DPS deve conter um e apenas um deles.

Há uma divergência menor de tamanho. O Anexo I indica 1-2V2 para `pTotTribFed`, `pTotTribEst` e `pTotTribMun`, mas o XSD usa `TSDec3V2`, que aceita, por exemplo, 100.00. — XSD local

**Regras de negócio (aba "RN DPS_NFS-e", linhas 529-541 em produção v1.01)**

Todas as regras abaixo são de nível 1 e têm efeito "Rej." (rejeição).

- **E0702, E0703 e E0704** (`vTotTribFed`, `vTotTribEst` e `vTotTribMun`): "Se valor for informado, então deve ser igual ou maior que 0 e menor ou igual o valor do serviço." — [Anexo I produção v1.01](https://www.gov.br/nfse/pt-br/biblioteca/documentacao-tecnica/documentacao-atual/anexo-i-sefin-adn-dps-nfse-snnfse-v1.01-20260209.xlsx)
- **E0706, E0707 e E0708** (`pTotTribFed`, `pTotTribEst` e `pTotTribMun`): "Se a alíquota for informada, então deve ser igual ou maior que 0 e menor ou igual a 100%." — mesma fonte
- **E0712** (`indTotTrib`):
  - Regra: "Se a situação do emitente da DPS perante o Simples Nacional na data de competência informada for ME/EPP, o choice indTotTrib nunca poderá ser informado."
  - Mensagem: "Para ME/EPP indTotTrib nunca poderá ser informado."
  - Fonte: mesma
- **E0713** (`indTotTrib` e `pTotTribSN`):
  - Regra: "Se a situação do emitente da DPS perante o Simples Nacional na data de competência informada for Não Optante, indTotTrib e pTotTribSN nunca poderá ser informado."
  - Mensagem: "Para Não Optante do SN os campos, indicador de informação de valor total de tributos e percentual aproximado do total dos tributos da alíquota do Simples Nacional (%), não podem ser informado."
  - Fonte: mesma
- **E0710** (`pTotTribSN`):
  - Regra: "Se a situação do emitente da DPS perante o Simples Nacional na data de competência informada for MEI, o choice pTotTribSN nunca poderá ser informado."
  - Mensagem: "Para MEI pTotTribSN nunca poderá ser informado."
  - Fonte: mesma

**Onde as regras rodam em produção v1.01**

Para E0710, E0712 e E0713, as colunas de execução são "1 | V | X | X | X". Isso quer dizer:
- Rodam nos Emissores Públicos Nacionais (Sefin, Web e App) na recepção da DPS enviada pelo prestador.
- Não rodam na NFS-e por decisão judicial ou administrativa (cStat=102).
- Não rodam no ADN quando o município compartilha a NFS-e.

As regras de faixa (E0702 a E0708) seguem o padrão "V | X | V | X", ou seja, também rodam no ADN. — [Anexo I produção v1.01](https://www.gov.br/nfse/pt-br/biblioteca/documentacao-tecnica/documentacao-atual/anexo-i-sefin-adn-dps-nfse-snnfse-v1.01-20260209.xlsx)

**Mudanças na produção restrita (Anexo I v1.02 de 08/12/2026, aba "RN DPS_NFS-e 1.02", linhas 590-602)**

- **E0712:** a regra perdeu a expressão "o choice": "...for ME/EPP, indTotTrib nunca poderá ser informado." A mensagem nova é "Para ME/EPP o indicador de informação de valor total de tributos não pode ser informado."
- **E0710:** a mensagem nova é "Para MEI o valor percentual aproximado do total dos tributos da alíquota do Simples Nacional (%) não pode ser informado."
- **E0713:** o texto não mudou.
- **Colunas de execução:** a planilha passou a ter colunas separadas para emitente prestador e para tomador/intermediário. E0710, E0712 e E0713 aparecem como "V | V | X | V | V | X | X | X | X": executadas para prestador e para tomador/intermediário nos emissores públicos, mas não na decisão judicial e não no ADN.

Fonte: [Anexo I PR v1.02](https://www.gov.br/nfse/pt-br/biblioteca/documentacao-tecnica/producao-restrita/anexo_i-sefin_adn-dps_nfse-snnfse_prodrest-v1-02-20261208.xlsx)

**Outros pontos verificados**

- Em nenhuma das duas planilhas existem regras E0705, E0709 ou E0711 ligadas ao totTrib. A numeração pula esses códigos. Não há regra de faixa para `pTotTribSN`, que fica limitado só pelo tipo 1-2V2. — Anexos I v1.01 e v1.02 (busca por "TotTrib" e "E070x/E071x")
- A NT 009 v1.02 (RTC) não menciona `totTrib`, `pTotTribSN` nem a Lei 12.741. A mudança de redação das regras aparece apenas no Anexo I de produção restrita. — [NT 009 v1.02](https://www.gov.br/nfse/pt-br/biblioteca/documentacao-tecnica/rtc/nt-009-se-cgnfse-v1-02.pdf)
- O agregador buscadorncm informa datas diferentes:
  - Diz que a redação da NT 009 está em "Anexo I, NT 009, 24/11/2026" e cita "Anexo VI v1.04.02" para a mensagem nova.
  - Diz que essa redação vale na produção restrita desde 20/10/2026 e nos "novos endereços de produção" a partir de 08/12/2026.
  - Não confirmei essas datas no gov.br. O documento oficial que obtive é o Anexo I PR v1.02 de 08/12/2026, e as mensagens dele coincidem com as citadas pelo agregador.
  - Fonte: [buscadorncm E0712](https://buscadorncm.com.br/nfse/erros/e0712)
- No fórum do ACBr, um desenvolvedor relata a rejeição E0712 para ME/EPP. A solução relatada foi enviar `indTotTrib` somente para regimes não Simples e mandar `pTotTribSN` para o Simples, o que passou em homologação. A primeira parte contradiz o E0713, que proíbe `indTotTrib` para não optante. É um relato de terceiro e não serve de fonte normativa. — [Fórum ACBr](https://www.projetoacbr.com.br/forum/topic/88669-acbr-8698-rejei%C3%A7%C3%A3o-e0712-para-meepp-indtottrib-nunca-poder%C3%A1-ser-informado/)

### Inferences

Matriz de quem pode usar cada opção, deduzida das regras E0710, E0712 e E0713 e do choice obrigatório:

| Situação no SN na competência | vTotTrib | pTotTrib | indTotTrib=0 | pTotTribSN |
|---|---|---|---|---|
| MEI | sim | sim | **sim (é o único que pode)** | **não (E0710)** |
| ME/EPP | sim | sim | **não (E0712)** | sim |
| Não optante | sim | sim | não (E0713) | não (E0713) |

- A situação é verificada "na data de competência", e não na data de emissão. Uma empresa desenquadrada do MEI ou excluída do Simples pode cair noutra linha da matriz conforme a competência informada.
- Como E0710, E0712 e E0713 não rodam no ADN, uma NFS-e emitida por sistema municipal e compartilhada com o ADN pode conter combinações que o Emissor Nacional rejeitaria. Isso não se aplica a quem emite pela API Sefin Nacional, que é o caso do GestãoNF.

### Gaps
- Não obtive o Anexo VI (tabela de mensagens) oficial, versão 1.04.02, para confirmar a data de vigência da nova redação em produção. A redação veio apenas do Anexo I PR v1.02 e do agregador.

## 2. Como o Emissor Nacional (web e app) pede essa informação ao MEI e à ME/EPP

### Takeaway
No Emissor Web, a informação é configurada uma vez em **Meu Perfil > Configurações**, no bloco **"VALOR APROXIMADO DOS TRIBUTOS"**. O emissor não calcula nada a partir do DAS ou do PGDAS-D.

O bloco mostra a "Opção atual no Simples Nacional", recuperada da RFB, e três opções de rádio:
- "Preencher os valores monetários em cada NFS-e emitida"
- "Configurar os valores percentuais correspondentes" (campos Federal, Estadual e Municipal em %)
- "Informar alíquota do Simples Nacional" (campo "Alíquota do Simples Nacional *" em %)

A terceira opção aparece somente para optantes do Simples. O guia manda a ME/EPP informar a **alíquota nominal**. Nas capturas dos guias v1.3 e v1.4 não existe a opção "não informar".

### Cited Findings

**Guia v1.4 (produção restrita, 24/11/2026), seção 3 "Configurações"**

O módulo "deve ser o primeiro a ser acessado". A tela "Configurações" tem dois blocos:
- **"INFORMAÇÕES PESSOAIS":** e-mail e telefone.
- **"VALOR APROXIMADO DOS TRIBUTOS":**
  - Campo "Opção atual no Simples Nacional *", descrito como "Texto | Obrigatório | Este campo é recuperado dos cadastros RFB".
  - Aviso: "* A informação acima foi obtida na base do Simples Nacional na data atual (dd/mm/aaaa). Esta informação pode variar conforme alterações na base do Simples Nacional."
  - Aviso: "As opções configuráveis para os valores aproximados dos tributos variam de acordo com a opção atual do Estabelecimento no Simples Nacional."
  - Instrução: "Selecione abaixo a opção que melhor atende ao seu perfil. Para cada emissão de NFS-e, a opção selecionada abaixo influenciará no cálculo/exibição dos valores totais dos tributos Federais, Estaduais e Municipais."

Fonte: [Guia Emissor Web v1.4 PR](https://www.gov.br/nfse/pt-br/biblioteca/documentacao-tecnica/producao-restrita/prod-res-guia-emissor-publico-nacional-web-snnfse-ern-v1-4-20261124.pdf), páginas 19-20.

Rótulos exatos das três opções na captura, com o texto de ajuda de cada uma:
- **"Preencher os valores monetários em cada NFS-e emitida":** "Se esta for a opção marcada, nenhum preenchimento será necessário" na configuração. O valor é digitado em cada nota.
- **"Configurar os valores percentuais correspondentes":** campos "Federal *", "Estadual *" e "Municipal *", todos em %. "Se esta for a opção marcada, deve-se preencher os percentuais 'Federal', 'Estadual' e 'Municipal'."
- **"Informar alíquota do Simples Nacional":** campo "Alíquota do Simples Nacional *" em %. "Se esta for a opção marcada, deve-se preencher a alíquota nominal do Simples Nacional aplicável ao emitente."

Fonte: [Guia v1.4](https://www.gov.br/nfse/pt-br/biblioteca/documentacao-tecnica/producao-restrita/prod-res-guia-emissor-publico-nacional-web-snnfse-ern-v1-4-20261124.pdf), páginas 19-20.

Texto do guia sobre a opção do Simples: "A opção 'Informar alíquota do Simples Nacional' será exibida somente para os optantes desse regime. Nesse caso, a ME/EPP informará a alíquota nominal a qual está sujeita nos termos do referido regime, conforme o art. 9º, do Decreto 8.264/2014, que regulamenta a Lei 12.741/2012." — [Guia v1.4](https://www.gov.br/nfse/pt-br/biblioteca/documentacao-tecnica/producao-restrita/prod-res-guia-emissor-publico-nacional-web-snnfse-ern-v1-4-20261124.pdf), páginas 19-20 e 81

**Na emissão completa (passo "Valores", seção "VALOR APROXIMADO DOS TRIBUTOS")**

- Texto do guia: "As informações dos valores aproximados dos tributos podem ser pré-configuradas, agilizando a emissão da NFS-e. Para isto, acesse a opção 'Configurações' no menu 'Meu Perfil'. Deve-se selecionar uma das opções e preencher os campos exibidos."
- A tela traz as mesmas três opções de rádio.
- Os subgrupos têm estes títulos:
  - "Valores monetários totais para os tributos Federal, Estadual e Municipal" (Federal, Estadual e Municipal em R$, todos "Obrigatório")
  - "Valores percentuais totais para os tributos Federal, Estadual e Municipal" (em %, todos "Obrigatório")
  - "Valor da alíquota para o regime do Simples Nacional", com o campo "Alíquota no Simples Nacional", descrito como "Informação da alíquota nominal do Simples Nacional | Valor | Obrigatório | Informar o valor da alíquota nominal do Simples Nacional aplicável ao emitente"

Fonte: [Guia v1.4](https://www.gov.br/nfse/pt-br/biblioteca/documentacao-tecnica/producao-restrita/prod-res-guia-emissor-publico-nacional-web-snnfse-ern-v1-4-20261124.pdf), páginas 81-82.

Ainda na emissão completa, fora do totTrib, o guia diz: "Quando o emitente tem os tributos relacionados apurados pelo Simples Nacional, as informações de Tributação Federal já estarão preenchidas e não podem ser alteradas". Não há menção a calcular o tributo aproximado a partir do DAS. — mesma fonte, bloco "OUTROS TRIBUTOS"

**MEI: emissão simplificada (seção 4.2)**

- "A Emissão Simplificada é disponível apenas para o MEI."
- Antes de usar, é preciso acessar "'Configurações' e 'Serviços Favoritos' no menu superior, preencha as informações de 'Valor aproximado dos Tributos' e crie os serviços favoritos". Se o MEI entrar na emissão simplificada sem configurar, o sistema exibe uma tela de aviso.
- Em Meu Perfil: "marcar a opção para os cálculos/exibição dos valores totais dos tributos Federais, Estaduais e Municipais".
- O guia não detalha quais opções aparecem para o MEI.

Fonte: [Guia v1.4](https://www.gov.br/nfse/pt-br/biblioteca/documentacao-tecnica/producao-restrita/prod-res-guia-emissor-publico-nacional-web-snnfse-ern-v1-4-20261124.pdf), seções 4.2.1 e 4.2.2.

**Guia de produção v1.3 (31/10/2026)**

- Tem a mesma tela de Configurações, com as mesmas três opções de rádio e o mesmo texto sobre a "alíquota nominal".
- Histórico de versões: 1.1 (23/09/2025), decisão judicial; 1.2 (27/07/2026), "Adequação do guia aos novos campos de IBS/CBS"; 1.3 (31/10/2026), item 11 "Alternância de Perfis e Procurações".

Fonte: [Guia Emissor Web v1.3 produção](https://www.gov.br/nfse/pt-br/biblioteca/documentacao-tecnica/documentacao-atual/guia-emissor-publico-nacional-web-snnfse-ern-v1.3-20261031.pdf), página 19.

**Documentos indicados na tarefa que não estão mais disponíveis**

- O link do "guia emissor publico nacional web snnfse-ern versao 1.2.1" (produção restrita) hoje devolve uma página de login do gov.br e não o PDF. O documento foi substituído pela v1.4. — [link antigo](https://www.gov.br/nfse/pt-br/biblioteca/documentacao-tecnica/producao-restrita/guia_emissor_publico_nacional_web_snnfse-ern_versao_1-2-1.pdf)
- O PDF "perguntas-e-respostas-nfse-v-1-1-20260922" devolve `{"error_type": "NotFound"}`. A página de Perguntas Frequentes não lista outro PDF de FAQ. — [link](https://www.gov.br/nfse/pt-br/perguntas-frequentes/perguntas-e-respostas-nfse-v-1-1-20260922.pdf)

**Relato de usuário (fórum, fevereiro de 2026)**

O usuário confirma as mesmas três opções no Emissor Nacional, diz que o campo é obrigatório e que o suporte não respondeu. Um respondente afirma que se deve usar a alíquota "Efetiva, calculada com base na RB dos 12 meses anteriores", o que contradiz o guia oficial, que fala em "alíquota nominal". — [Contábeis fórum 412631](https://www.contabeis.com.br/forum/tributos-estaduais-municipais/412631/emissor-nacional-de-nfs-e-valor-percentual-aproximado-do-total-dos-tributos-da-aliquota-do-sn/)

### Inferences
- **O emissor não sugere valor nenhum.** Ele não pré-preenche nem calcula a partir do PGDAS-D ou do DAS: o próprio usuário digita o percentual, a alíquota ou os valores, uma vez na configuração ou em cada nota. O que o sistema preenche automaticamente é apenas a "Opção atual no Simples Nacional", vinda da RFB.
- **A opção "não informar" não aparece nas capturas.** Pelas regras (seção 1), `indTotTrib=0` só é aceito para o MEI. As capturas dos guias mostram uma conta optante com as três opções, o que é coerente com uma ME/EPP. É plausível, mas não confirmado, que o MEI veja uma opção de "não informar" no lugar de "Informar alíquota do Simples Nacional", já que E0710 proíbe `pTotTribSN` para o MEI.
- **Mapeamento provável entre opção e XML:** "valores monetários" vira `vTotTrib`, "percentuais" vira `pTotTrib` e "alíquota do SN" vira `pTotTribSN`. O guia não declara esse mapeamento, mas os títulos das seções coincidem com as descrições do leiaute.

### Gaps
- **Tela do MEI:** não encontrei nenhuma captura ou texto oficial mostrando as opções exibidas ao MEI (por exemplo, se aparece algo como "Não informar valor estimado (Decreto 8.264/2014)" ou se "Informar alíquota do Simples Nacional" fica oculta). Confirmar isso exige acesso real ao emissor com um CNPJ de MEI.
- **App NFS-e Mobile:** não encontrei guia oficial do aplicativo nem descrição de como ele trata o totTrib.
- **FAQ:** o PDF oficial "Perguntas e respostas NFS-e v1.1/v1.2/v1.3 2026" não foi localizado, porque o link está em NotFound.

## 3. O que dizem a Lei 12.741/2012, o Decreto 8.264/2014 e as normas de 2026 sobre o cálculo no Simples e a obrigatoriedade da NFS-e nacional

### Takeaway
A Lei 12.741/2012 exige que o documento fiscal informe o valor aproximado da totalidade dos tributos federais, estaduais e municipais, apurado por mercadoria ou serviço.

O Decreto 8.264/2014 regulamenta a lei:
- Exige três resultados separados, um por ente tributante.
- Permite estimativa semestral feita por instituição de âmbito nacional ou médias por NCM/NBS. É a base usada pela tabela do IBPT, mas o decreto não cita o IBPT.
- Torna a informação **facultativa para o MEI** (art. 8º).
- Permite que ME/EPP do Simples informem **"apenas a alíquota a que se encontram sujeitas"** no regime, acrescida de estimativa de IPI, ST e monofásico anterior quando for o caso (art. 9º).

A Resolução CGSN 191/2026 torna obrigatório para ME/EPP do Simples o uso do Emissor Nacional da NFS-e (web ou API) a partir de 01/11/2026. Ela revogou a Resolução CGSN 189/2026, que fixava 01/09/2026.

### Cited Findings

**Lei 12.741/2012, art. 1º**

- Caput: "deverá constar, dos documentos fiscais ou equivalentes, a informação do valor aproximado correspondente à totalidade dos tributos federais, estaduais e municipais, cuja incidência influi na formação dos respectivos preços de venda." — [Lei 12.741/2012](https://www.planalto.gov.br/ccivil_03/_ato2011-2014/2012/lei/l12741.htm)
- § 1º: a apuração deve ser feita "em relação a cada mercadoria ou serviço, separadamente".
- § 3º: as informações são elaboradas "em termos de percentuais sobre o preço a ser pago".
- § 5º: lista os tributos considerados, entre eles ICMS, ISS, IPI, IOF, PIS/Pasep, Cofins e Cide.
- § 12: inclui as contribuições previdenciárias quando a folha de pagamento é custo direto.
- A lei não traz dispositivo específico sobre o Simples Nacional. Os §§ 4º e 9º e o art. 4º foram vetados.

Fonte: [Lei 12.741/2012](https://www.planalto.gov.br/ccivil_03/_ato2011-2014/2012/lei/l12741.htm)

**Lei 12.741/2012, art. 5º (sanções)**

O descumprimento sujeita o infrator às sanções do CDC (Capítulo VII do Título I da Lei 8.078/1990). A fiscalização foi "exclusivamente orientadora até 31 de dezembro de 2014" (redação da MP 649/2014), e esse período já terminou. — [Lei 12.741/2012](https://www.planalto.gov.br/ccivil_03/_ato2011-2014/2012/lei/l12741.htm)

**Decreto 8.264/2014**

- **Art. 2º:** nas vendas ao consumidor, a informação "constará de três resultados segregados para cada ente tributante" (federal, estadual e municipal).
- **Art. 3º, § 7º:** admite informar a carga da última etapa da cadeia, acrescida de estimativa de IPI, ST e monofásico anterior.
- **Art. 5º:** a estimativa é feita por operação ou, à escolha do vendedor, "calculado e fornecido, semestralmente" por instituição de âmbito nacional reconhecidamente idônea. O parágrafo único admite médias por NCM e NBS.
- **Art. 6º:** os valores têm "caráter meramente informativo".
- **Art. 7º:** sanções do CDC.
- **Art. 8º:** "O disposto neste Decreto é facultativo para o Microempreendedor Individual".
- **Art. 9º:** as ME/EPP optantes pelo Simples "poderão informar apenas a alíquota a que se encontram sujeitas nos termos do referido regime", desde que acrescida de percentual ou valor estimado de IPI, substituição tributária e monofásico anterior, quando houver.

Fonte: [Decreto 8.264/2014](https://www.planalto.gov.br/ccivil_03/_ato2011-2014/2014/decreto/d8264.htm)

**Resolução CGSN 191/2026**

- A norma é de 04/08/2026, foi publicada no DOU em 10/08/2026 e revogou a Resolução CGSN 189/2026, que fixava 01/09/2026.
- ME e EPP optantes que prestem serviços sujeitos a NFS-e devem usar o Emissor Nacional da NFS-e, pela aplicação web ou por API, a partir de 01/11/2026.
- Segundo o LegisWeb, as regras de CBS e IBS para optantes produzem efeitos somente a partir de 01/01/2027.
- Fontes (secundárias): [Fenacon](https://fenacon.org.br/noticias/simples-nacional-nfs-e-nacional-sera-obrigatoria-para-me-e-epp-a-partir-de-1o-de-novembro-de-2026/), [LegisWeb](https://www.legisweb.com.br/noticia/?id=34185), [CRC-SP](https://online.crcsp.org.br/portal/noticias/noticia.asp?c=11276) e uma [cópia da Resolução CGSN 191/2026 no site da SEEC-DF](https://economia.df.gov.br/documents/d/seec/resol-cgsn-n-191-2026-pdf).

### Inferences
- **ME/EPP:** os três caminhos são juridicamente válidos.
  - Pelo art. 9º do decreto, a ME/EPP pode usar o `pTotTribSN`.
  - Alternativamente, pode informar os valores por esfera (`vTotTrib` ou `pTotTrib`), seguindo o art. 2º, pelo cálculo próprio ou por tabela de instituição nacional, como o IBPT.
  - O que a ME/EPP **não** pode é "não informar". Isso é coerente com o decreto, que dá a faculdade somente ao MEI.
- **MEI:** o leiaute replica fielmente o decreto. `indTotTrib=0` corresponde à faculdade do art. 8º, e a proibição de `pTotTribSN` (E0710) faz sentido porque o MEI recolhe valores fixos, sem alíquota percentual do Simples.
- **Separação por esfera:** quem usa `pTotTribSN` informa um percentual único, sem separar federal, estadual e municipal. É a exceção do art. 9º à regra dos "três resultados segregados" do art. 2º.

### Gaps
- Não confirmei o texto integral da Resolução CGSN 191/2026 no DOU nem no portal do Simples Nacional. Usei notícias e a cópia da SEEC-DF, sem abrir o PDF.
- Não encontrei orientação da Receita Federal ou do CGSN, em FAQ do Simples ou em Perguntas e Respostas, sobre como uma ME/EPP deve calcular o tributo aproximado na NFS-e nacional, além do que diz o guia do emissor.

## 4. O que o pTotTribSN deve conter: alíquota efetiva ou nominal

### Takeaway
A única orientação oficial encontrada é a dos guias do Emissor Web (v1.3 de produção e v1.4 de produção restrita): a ME/EPP informa a **"alíquota nominal a qual está sujeita"** no Simples, com base no art. 9º do Decreto 8.264/2014.

Nem o leiaute nem o XSD definem se o valor é nominal ou efetivo. Eles falam apenas em "Valor percentual aproximado do total dos tributos da alíquota do Simples Nacional (%)".

O decreto diz "a alíquota a que se encontram sujeitas", acrescida de IPI, ST e monofásico quando houver. Fontes de terceiros recomendam a alíquota efetiva, o que diverge do guia.

### Cited Findings
- Guia v1.4, campo "Alíquota no Simples Nacional": "Informação da alíquota nominal do Simples Nacional | Obrigatório | Informar o valor da alíquota nominal do Simples Nacional aplicável ao emitente". Também diz: "a ME/EPP informará a alíquota nominal a qual está sujeita nos termos do referido regime, conforme o art. 9º, do Decreto 8.264/2014". — [Guia v1.4 PR](https://www.gov.br/nfse/pt-br/biblioteca/documentacao-tecnica/producao-restrita/prod-res-guia-emissor-publico-nacional-web-snnfse-ern-v1-4-20261124.pdf); [Guia v1.3 produção](https://www.gov.br/nfse/pt-br/biblioteca/documentacao-tecnica/documentacao-atual/guia-emissor-publico-nacional-web-snnfse-ern-v1.3-20261031.pdf)
- Leiaute: "Valor percentual aproximado do total dos tributos da alíquota do Simples Nacional (%)", formato 1-2V2. Não fala em nominal nem em efetiva. — [Anexo I PR v1.02](https://www.gov.br/nfse/pt-br/biblioteca/documentacao-tecnica/producao-restrita/anexo_i-sefin_adn-dps_nfse-snnfse_prodrest-v1-02-20261208.xlsx)
- Decreto 8.264/2014, art. 9º: "poderão informar apenas a alíquota a que se encontram sujeitas nos termos do referido regime", acrescida de IPI, ST e monofásico quando houver. — [Decreto 8.264/2014](https://www.planalto.gov.br/ccivil_03/_ato2011-2014/2014/decreto/d8264.htm)
- Opinião de terceiro: usar a alíquota "Efetiva, calculada com base na RB dos 12 meses anteriores". — [Contábeis fórum](https://www.contabeis.com.br/forum/tributos-estaduais-municipais/412631/emissor-nacional-de-nfs-e-valor-percentual-aproximado-do-total-dos-tributos-da-aliquota-do-sn/)

### Inferences
- **"Nominal" é ambíguo.** Na LC 123/2006 (redação da LC 155/2016), "alíquota nominal" é o percentual da faixa nos Anexos, por exemplo 6% na 1ª faixa do Anexo III. A "alíquota efetiva" é calculada com a RBT12 e a parcela a deduzir.
  - Ao pé da letra, o guia manda informar a alíquota da faixa. Isso superestima a carga, salvo na 1ª faixa, onde nominal e efetiva coincidem.
  - A alíquota efetiva é mais fiel ao "valor aproximado" da Lei 12.741.
  - Não existe validação que confira o valor contra o PGDAS-D. A única restrição é o formato 1-2V2.
  - Para o GestãoNF, as duas leituras passam na validação. A escolha é de produto e de conformidade, e cabe ao contador.
- Pelo art. 9º, se houver IPI, ST ou monofásico, esses valores deveriam ser somados ao percentual. Para prestadores de serviço puros, normalmente não se aplica.

### Gaps
- Não encontrei FAQ oficial da NFS-e, Solução de Consulta da RFB nem Resolução do CGSN que defina se o `pTotTribSN` é a alíquota nominal ou a efetiva. A afirmação "nominal" consta apenas do guia do emissor.
- Não sei se o Emissor Web valida ou sugere a faixa do Simples ao digitar a alíquota. O guia não menciona isso.
