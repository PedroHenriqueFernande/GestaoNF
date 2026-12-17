# NFS-e: nota real (produção)

## Quando usar
Ativação da emissão real (tpAmb 1), reversão, chave dos certificados e resposta aos alertas `nfse_operator_alert`.
Escopo: competências até 12/2026 sempre; a partir de 01/01/2027 a emissão depende das flags do IBS/CBS (seção "IBS/CBS (competência 2027)"). Com as flags desligadas, a prévia bloqueia competência de 2027.

## Ativação
> **Estado atual (D16, 08/12/2026):** produção no leiaute **1.01 (NT 004)**, com o pacote oficial `esquemas-xsd-v1.01-20260209` em `contracts/production-20260209/` (fonte: https://www.gov.br/nfse/pt-br/biblioteca/documentacao-tecnica/documentacao-atual/esquemas-xsd-v1.01-20260209.zip). Correções locais comentadas: série sem âncoras e chave alfanumérica. A homologação segue em 1.02. Limitação: CNPJ alfanumérico não emite em produção até a troca. Handshake com `sefin.nfse.gov.br:443`: TLS 1.2 conclui; TLS 1.3 é recusado (reset).

1. Confirmar no Portal Nacional os endpoints da SEFIN e do ADN de produção em vigor (hoje no leiaute 1.01). Registrar URL, data e versão. A publicação dos endpoints e do pacote XSD 1.02 é tratada em "Troca do leiaute de produção (1.01 → 1.02)".
2. Conferir no Swagger de produção: `POST /nfse`, `GET /dps/{id}`, `GET /nfse/{chave}`, `POST`/`GET` de eventos e os campos `dpsXmlGZipB64`, `nfseXmlGZipB64`, `pedidoRegistroEventoXmlGZipB64` e o formato da consulta de eventos. Divergência = ajuste em `backend/src/fiscal/nfse-national.client.ts` antes de seguir.
3. Pacote de produção já copiado em `backend/src/fiscal/contracts/production-20260209/` (D16): conferir que a pasta está íntegra (10 XSD, correções locais só as comentadas com `GestaoNF 08/12/2026`).
4. Entrada `PRODUCTION` de `backend/src/fiscal/nfse-environments.ts` já registrada: `layoutVersion: '1.01'`, `contractId: 'national-production-20260209'`, `schemaDir: 'production-20260209'`, `allowedHost: 'sefin.nfse.gov.br'`. Conferir o host na URL do passo 6. As tabelas `services.json` e `nbs-codes.json` continuam únicas, na pasta da homologação.
5. Confirmar que a migração 0069 (índices parciais de pendência fiscal) foi aplicada no banco de produção. Os índices acompanham a trava da empresa: sem eles, a consulta de pendência varre `nfse_dps` e `nfse_document_events` enquanto a linha da empresa está travada e alonga a fila das emissões. Nunca aplicar a 0069 depois da ativação.
6. No `.env` do servidor: `NFSE_SEFIN_PRODUCTION_URL=<base publicada>` e `NFSE_PRODUCTION_ENABLED=true`. Reiniciar API e worker.
7. Rodar `npm run test -w @gestaonf/api -- nfse-production` e `npm run typecheck -w @gestaonf/api`.
8. Empresa piloto: Tipo de emissão = Produção; criar a série de produção com o próximo número livre (perguntar se o CNPJ já emitiu por outro software); executar o teste de conexão.
9. Emitir a nota piloto de baixo valor, competência 12/2026. Conferir no Portal Nacional, baixar XML e DANFSe, escanear o QR Code e comparar o DANFSe com o Anexo I da NT 008. Na comparação com o Anexo I, a margem impressa é de 0,30 cm, conforme as posições da tabela 2.4.5. O item 2.2.2 pede de 0,15 a 0,20 cm. Esse desvio é conhecido e aceito. Só reabrir se a SEFIN ou o município apontarem a margem.
10. Cancelar uma nota piloto e conferir no Portal.

## Troca do leiaute de produção (1.01 → 1.02)
A produção emite no leiaute 1.01 (D16) até a SEFIN publicar os endpoints e o pacote XSD 1.02 (adequação recomendada até 01/01/2027; a Release 4 da NT 009 é de 24/12/2026). A troca é configuração: o montador não muda.

1. Confirmar no Portal a publicação dos endpoints 1.02 de produção e do pacote XSD 1.02. Registrar URL, data e versão.
2. Conferir que não há pendência assinada em produção. Esta consulta só lê; se houver pendência, reconciliar ou esperar antes da troca (o snapshot não grava o leiaute: o XML é montado e assinado com o registro vigente, então um já assinado e pendente na troca ficaria no leiaute errado):
   ```sql
   SELECT 'dps', id, status FROM nfse_dps WHERE environment = 'PRODUCTION' AND status IN ('RESERVED','READY','SENDING','UNKNOWN')
   UNION ALL
   SELECT 'evento', id, status FROM nfse_document_events WHERE environment = 'PRODUCTION' AND status IN ('PENDING','READY','SENDING','UNKNOWN');
   ```
3. Copiar o pacote para `backend/src/fiscal/contracts/production-<AAAAMMDD>/`. Correção local só para âncoras `^`/`$` (o libxml2 as lê como literais) e chave alfanumérica, sempre comentada com `GestaoNF <data>`. Conferir no pacote novo os 4 tipos de chave (TSChaveNFSe, TSIdNFSe, TSIdPedRegEvt, TSIdEvento) com a regra da D16. O teste "os dois pacotes usam a mesma regra de chave" só olha os pacotes listados nele: incluir a pasta nova.
4. Na entrada `PRODUCTION`: `layoutVersion: '1.02'`, `contractId: 'national-production-<AAAAMMDD>'`, `schemaDir: 'production-<AAAAMMDD>'` e, se mudar, `allowedHost`. Atualizar o teste "registro: produção 1.01…" e as expectativas `1.01` da etapa E11 em `backend/tests/nfse-production.test.ts`. O montador não muda.
5. Pôr a URL nova em `NFSE_SEFIN_PRODUCTION_URL` e reiniciar API e worker.
5a. Logo depois do reinício, repetir a consulta de pendências do passo 2. DPS ou evento assinado em 1.01 entre a consulta e o reinício vai para o endpoint 1.02. O esperado é a recusa E1235: DPS REJECTED e número pulado (D14), sem efeito fiscal; o evento recusado pode ser pedido de novo. Registrar os IDs e conferir o desfecho de cada um.
6. Rodar `npm run test -w @gestaonf/api -- nfse-production` e `npm run typecheck -w @gestaonf/api`. Emitir e cancelar uma nota piloto.
7. Retirar `production-20260209/` só quando nenhuma pendência de produção depender dele.

## Reversão
`NFSE_PRODUCTION_ENABLED=false` e reiniciar API e worker. A emissão em produção passa a mostrar "Emissão de nota real indisponível no momento. Contate o suporte."
Com a nota real desligada, **nenhuma chamada** é feita à SEFIN de produção, nem consulta:
- DPS ainda não enviadas são descartadas automaticamente ao serem processadas.
- DPS com resultado incerto e cancelamentos pendentes **ficam travados**: as tentativas automáticas se esgotam sem consultar e geram `DPS_UNKNOWN_EXHAUSTED` / `EVENT_STALE` (e `OUTBOX_FAILED`). As empresas afetadas mostram "Nota travada, aguarde." até a reconciliação.
- As rotas de reconciliação também não consultam enquanto a nota real estiver desligada.

Depois de religar (`NFSE_PRODUCTION_ENABLED=true` e reinício), reconciliar cada recurso dos alertas: `POST /fiscal/nfse/dps/:id/reconcile` e `POST /fiscal/nfse/document-events/:id/reconcile`.

## Ensaio do transporte (antes da ativação)
A classificação de falhas de transporte (certificado recusado × falha de conexão × incerto) foi inferida do comportamento do TLS. Um servidor que recusa o certificado do cliente pode não enviar alerta TLS: em teste local, com TLS 1.3 o cliente vê o handshake concluído e depois `ECONNRESET`; com TLS 1.2 o `ECONNRESET` chega antes do handshake terminar.

1. Registrar as versões de TLS aceitas pela SEFIN (homologação e, quando publicada, produção):
   `openssl s_client -connect <host>:443 -tls1_3 </dev/null` e o mesmo com `-tls1_2`. Anotar qual handshake conclui.
2. Em homologação, com um certificado A1 de outro CNPJ (ou vencido) carregado numa empresa de teste e com a validação local da prontidão contornada só para o ensaio, executar o teste de conexão e uma emissão. Registrar: status HTTP (se houver), `code` do erro Node, versão TLS negociada e o estado final da DPS.
3. Interpretar:

   | Observado | Comportamento do sistema | Ação |
   |---|---|---|
   | HTTP 401/403 | Certificado recusado; DPS descartada com o texto de certificado | Nenhuma |
   | Alerta TLS (`ERR_SSL_*ALERT*`) já listado | Idem | Nenhuma |
   | Alerta TLS não listado | Resultado incerto (consulta) | Acrescentar o código em `CLIENT_CERTIFICATE_ALERTS` (`backend/src/fiscal/nfse-national.client.ts`) e repetir o ensaio |
   | `ECONNRESET` antes do handshake (TLS 1.2) | Falha de conexão; novas tentativas e descarte com o texto de conexão | Aceito: seguro, só a mensagem é genérica |
   | `ECONNRESET` depois do handshake (TLS 1.3) | Resultado incerto: DPS em UNKNOWN, empresa com "Nota travada, aguarde." até esgotar as consultas e gerar `DPS_UNKNOWN_EXHAUSTED` | Aceito: não é possível provar que o pedido não foi lido; **não reclassificar**. Seguir o procedimento abaixo |
4. Procedimento quando houver `DPS_UNKNOWN_EXHAUSTED` ou falhas de conexão repetidas numa empresa: executar o teste de conexão da empresa. Se ele falhar no transporte e outra empresa funcionar no mesmo ambiente, tratar como certificado recusado: pedir ao cliente um A1 válido, enviá-lo, repetir o teste de conexão e só então `POST /fiscal/nfse/dps/:id/reconcile` (a consulta com o certificado válido resolve a DPS como autorizada ou a mantém para análise no Portal Nacional).
5. Registrar data, ambiente, versão TLS e o resultado de cada linha observada neste documento.

## IBS/CBS (competência 2027)
Para o Simples (MEI e ME/EPP, Anexo III), o grupo IBSCBS passa a ser obrigatório na DPS com competência a partir de 01/01/2027. Spec: "GestãoNF - IBS CBS do Simples - Spec" (seção 13). A classificação (cIndOp e cClassTrib) fica no cadastro do serviço, aba Fiscal.

**Variáveis (uma por ambiente, lidas no início do processo):**
- `NFSE_IBSCBS_HOMOLOGATION_ENABLED` e `NFSE_IBSCBS_PRODUCTION_ENABLED`, com `true` para ligar. Qualquer outro valor, ou ausente, é desligada. `.env.example` traz as duas com `false`.
- Desligada: competência a partir de 2027 gera `COMPETENCE_2027_UNSUPPORTED` na prévia (as demais pendências do IBS/CBS continuam aparecendo) e nada muda para 2026, exceto o bloqueio da categoria 13 (Anexo IV com construção civil; a 14 foi liberada pela funcionalidade "Anexo IV e Fator R", seção abaixo) e os dois avisos novos da prontidão (`IBS_CBS_REGIME`, `SERVICES_IBS_CBS`).
- Ligada: a prévia aplica as regras do IBS/CBS e a DPS leva o grupo, no leiaute do ambiente (1.02 na homologação, 1.01 na produção).
- Ligar ou desligar exige reiniciar API e worker.

**Sequência:**
1. Antes do deploy, contar na produção os serviços ativos com `simples_activity_code in ('13','14')`; a leitura no Neon só com pedido do Pedro.
2. Deploy com as duas flags desligadas (para 2026 o comportamento atual se mantém, exceto o bloqueio das categorias 13 e 14 e os avisos novos da prontidão). A migration `0093_ibs_cbs_classification` só acrescenta colunas e checks.
3. Ligar a flag de homologação, reiniciar API e worker e emitir notas de teste com competência 2027.
4. Backfill em produção (preenche a classificação AUTO dos serviços de combinação única), **somente com pedido explícito do Pedro**:
   - simulação: `npm run ibs-cbs:backfill -w @gestaonf/api` (usa `SYSTEM_DATABASE_URL`, imprime host e banco sem credenciais, o modo, os totais e uma linha por empresa);
   - gravação: o mesmo comando com `-- --apply`. É idempotente: só toca serviço sem classificação e nunca altera serviço MANUAL.
   - Serviço pendente (sem combinação única) precisa de escolha manual na aba Fiscal.
5. Ativação em produção a partir de 01/01/2027, conforme combinado com o Pedro (Etapa G do Plan). Como a prévia já recusa competência futura, ligar a flag de produção antes de 01/01 não altera nenhuma nota de 2026; a exigência passa a valer sozinha na virada do ano. O custo é ligar sem ter feito os testes T0.4 e T0.5 do dia 01/01.

**Reversão:** `NFSE_IBSCBS_PRODUCTION_ENABLED=false` e reiniciar API e worker. Volta o bloqueio de competência 2027; notas de 2026 não são afetadas. Notas de 2027 já autorizadas continuam válidas (cancelamento e consulta seguem funcionando).

**Tabelas oficiais:**
- Ficam em `backend/src/fiscal/contracts/rtc-20261216/` (`operation-indicators.json`, `correlation.json`, `class-codes.json` e `manifest.json` com origem e SHA-256). O módulo único é `backend/src/fiscal/ibs-cbs-tables.ts`.
- Atualização: gerar uma pasta nova com `backend/scripts/rtc-tables/gen_rtc.py` (o cabeçalho do script traz o uso e a forma de reproduzir a versão atual), apontar `IBS_CBS_TABLES_VERSION` para ela e rodar `tests/ibs-cbs-tables.test.ts` (teste de carga). Não editar os JSON à mão.
- NBS aceito = Anexo B do pacote nacional (`homologation-20261124/nbs-codes.json`) ou Anexo VIII. Nova versão do Anexo B entra como pasta nova; conferir de tempos em tempos a biblioteca técnica do gov.br/nfse (risco R10 da Spec). Anexo B vigente no gov.br: v1.01 de 22/01/2026, anterior ao pacote 20261124; sem versão mais nova em 16/12/2026.

**Resultado da Etapa 0 (homologação, 16/12/2026, Produção Restrita, leiaute 1.02, série 900, empresa MEI de Brasília):**

| Teste | Envio | Resultado |
|---|---|---|
| T0.1 | 010701/115013000, 100301/000001, cliente com endereço | autorizada |
| T0.2 | igual, cliente sem endereço | recusa E0239 (tomador sem endereço nacional quando o cIndOp aponta o adquirente) |
| T0.2b | cliente sem endereço, 050101/000001 | autorizada |
| T0.3 | sem 200xxx para 01.07; extra 040101/123012200 com 100301/200029 | autorizada, redução de 60% aplicada |
| T0.6 | 010701/120012000 (par fora do Anexo VIII) | autorizada: a SEFIN não valida a correlação (aviso, não erro) |

Retorno do MEI: `vTotNF = vLiq`; `gTribSN`, `pIBSSN`, `pCBSSN` e `regApIBSCBSSN` ausentes; IBS e CBS calculados pela SEFIN. `cLocalidadeIncid` = município do emitente (5300108). NBS só do Anexo VIII foi aceito pela SEFIN.
Chaves de acesso das notas de homologação arquivadas (conferência no Portal Nacional): `5300108227046684900013000000000000142612009005PCQ9` (T0.6, nota 14, nDPS 1), `530010822704668490001300000000000015261200900MVIM2` (T0.1), `530010822704668490001300000000000016261200900J1Z19` (T0.2b) e `530010822704668490001300000000000017261200900EX2T9` (T0.3).

**Ainda por fazer (a partir de 01/01/2027):** T0.4 (competência 01/2027 sem o grupo, recusa esperada) e T0.5 (competência 01/2027 com o grupo, autorizada, DANFSe conferido). ME/EPP não foi testado (sem CNPJ e certificado ME/EPP): o comportamento continua inferido.

**DANFSe:** lê CST, cClassTrib e finalidade pelo caminho de cada leiaute (1.02 em `trib/CST` e `infDPS/finNFSe`; 1.01 em `trib/gIBSCBS` e `IBSCBS/finNFSe`). "Valor líquido + IBS/CBS" é o `vTotNF` do XML e "Total do IBS/CBS" é `vIBSTot + vCBS` do XML, também para MEI (decisão do Pedro, 16/12). O documento não leva aviso.

## Retenções e Anexo IV
Spec: "GestãoNF - Anexo IV e Fator R - Spec" (seção 13). A funcionalidade libera a categoria 14 do Simples (Anexo IV sem construção civil), a retenção de ISS e de INSS na NFS-e de ME/EPP, serviços de local da prestação no município da empresa (vigilância, limpeza) e a calculadora do Fator R.

**Sem flag e sem variável de ambiente:** o comportamento vale no deploy. **Reversão:** deploy da versão anterior; as notas já emitidas não mudam. A migration `0096_anexo_iv_fator_r` só acrescenta colunas e checks (journal idx 94; 0094 e 0095 ficam reservadas à RLS do CRM) e fica no banco numa reversão.

**O que muda para os controles tributários existentes.** Antes, controle com `inss_rate_percent > 0` ou `iss_withholding_suggestion = true` bloqueava a prévia (`FEDERAL_TAX_UNSUPPORTED` e `WITHHOLDING_UNSUPPORTED`). Agora ele vale: a nota de ME/EPP sai com a retenção; MEI recebe `WITHHOLDING_MEI`; INSS fora da categoria 14 recebe `INSS_RETENTION_ANNEX_IV_ONLY`; cliente sem CNPJ e endereço completo recebe `WITHHOLDING_CUSTOMER_REQUIRED`.

**Contagem prévia em produção (só com pedido explícito do Pedro).** Só leitura, no Neon (`PROD_US_DATABASE_URL` informada na execução), em transação `READ ONLY`, sem imprimir nomes nem CNPJs no log.

**Atenção ao papel:** as tabelas têm RLS forçado (`FORCE ROW LEVEL SECURITY`) com políticas só para `gestaonf_app` e `gestaonf_system`. Um dono sem `BYPASSRLS` recebe **0 linhas, sem erro**, e isso pareceria "nenhuma empresa afetada". Rode a consulta com o papel `gestaonf_system` (ou confira antes que `SELECT rolbypassrls FROM pg_roles WHERE rolname = current_user` dá `true`) e use o `SELECT count(*)` de sanidade abaixo: ele precisa dar **mais que zero**; se der zero, o papel não enxerga os dados e a contagem não vale.
```sql
BEGIN TRANSACTION READ ONLY;
-- 0) Sanidade: precisa dar mais que zero, senão o papel não enxerga as linhas (RLS forçado).
SELECT count(*) AS controles_visiveis FROM nfse_tax_profiles;
-- 1) Controles ativos com alguma revisão que passa a valer (contagem conservadora: qualquer revisão, não só a vigente).
SELECT p.company_id,
       count(DISTINCT p.id) FILTER (WHERE r.inss_rate_percent > 0) AS controles_inss,
       count(DISTINCT p.id) FILTER (WHERE r.iss_withholding_suggestion) AS controles_iss_retido
FROM nfse_tax_profiles p JOIN nfse_tax_profile_revisions r ON r.profile_id = p.id AND r.company_id = p.company_id
WHERE p.status = 'ACTIVE' AND (r.inss_rate_percent > 0 OR r.iss_withholding_suggestion)
GROUP BY p.company_id;
-- 2) Itens de venda com o snapshot congelado que, sem nota ativa, passariam a emitir com retenção (teto: conta também itens já emitidos).
SELECT i.company_id, count(*) AS itens
FROM sale_items i
WHERE ((i.tax_snapshot->>'inssRatePercent')::numeric > 0 OR (i.tax_snapshot->>'issWithholdingSuggestion')::boolean)
GROUP BY i.company_id;
ROLLBACK;
```
O resultado (quantidade por empresa, em ids) vai para o Pedro antes do deploy, e a decisão de avisar alguém é dele. Para o número exato dos itens, cruzar com as notas ativas pelo mesmo critério de `saleFiscalState`.

**Deploy:** na ordem segura do projeto (migration no Neon só com pedido do Pedro, depois backend, depois frontend). Depois do deploy do backend: uma prévia em homologação de uma venda ME/EPP com retenção (sem enviar) para conferir o aviso `WITHHOLDING_SUMMARY` e o XML gerado. Não há teste real na SEFIN: a empresa do Pedro é MEI.

**Prévias abertas no deploy.** O hash da prévia passou a incluir o grupo `withholding`. Prévias geradas antes do deploy e ainda não emitidas caem em "Os cadastros mudaram. Gere outra prévia." ao emitir. Basta abrir a prévia de novo. A chave do grupo das notas de 2026 sem retenção não muda.

**Recusas da SEFIN.** E0655 e E0657 (o município não prevê a retenção do ISS para o serviço ou o tomador) viram a mensagem "A SEFIN recusou a retenção do ISS: o município não prevê retenção para este serviço ou este cliente. Nada foi emitido. Revise a Retenção do ISS no controle tributário do serviço e emita de novo.", com o detalhe da SEFIN na linha seguinte. A DPS fica `REJECTED` e cada tentativa usa um número novo. A solução da pessoa é mudar a Retenção do ISS do controle para "Sugerir sem retenção".

**07.10 (limpeza e conservação).** Emite com competência até 31/12/2026. A partir de 01/01/2027 a prévia barra com `IBS_CBS_ITEM_PENDING` até o teste em homologação (pendência P-5 da Spec): depois dele, tirar `'07.10'` de `IBS_CBS_PENDING_SERVICE_ITEMS` em `backend/src/fiscal/nfse-ibs-cbs-rules.ts` e atualizar a ajuda (`servicos.md` e `emitir-nfse.md`).

## Alíquota do Simples só no controle
Spec: "GestãoNF - Anexo IV e Fator R - Spec" (D9 revisada, RN12, seções 6 a 8). A Alíquota do Simples (tributos aproximados) sai do cadastro da empresa e passa a ser obrigatória, só para ME/EPP, na revisão do controle tributário. A prévia da nota usa, em ordem: o valor informado na prévia, o valor congelado da nota substituída, a alíquota do controle do item e a **reserva legada** do item. A empresa não entra mais. A coluna `companies.simples_total_tax_percent` continua no banco e no GET, sem tela e sem escrita pela API (a remoção é uma limpeza futura).

**Sem flag e sem variável de ambiente.** A migration `0097_simples_tax_legacy_item` só acrescenta a coluna `sale_items.legacy_simples_total_tax_percent` e seu check (journal idx 95; 0094 e 0095 ficam reservadas à RLS do CRM). Reversão: deploy anterior do backend e do frontend; a coluna nova fica sem uso e as notas já emitidas não mudam.

**Ordem do deploy (migration e preenchimento no Neon só com pedido explícito do Pedro):**
1. Migration `0097` no Neon.
2. Simulação do preenchimento, com `SYSTEM_DATABASE_URL` (papel `gestaonf_system`) de produção informada só na execução: `npm run simples-tax:backfill -w @gestaonf/api -- --items-before=<agora, em ISO 8601>`. Imprime host e banco sem credenciais, o modo, o corte e uma linha por empresa só com o id e as contagens (`revisões`, `controles`, `itens`). O corte é obrigatório e vale também na simulação.
3. Gravação, logo antes do deploy do backend, com o mesmo corte: o mesmo comando com `--apply`. Para empresas ME/EPP com a alíquota guardada na empresa, ele copia a alíquota para as revisões de controle que não têm alíquota, cria o controle "Padrão" (empresa inteira, padrão, ativo, vigente desde 2000-01-01) quando não existe um padrão ativo de empresa inteira, e grava a reserva legada nos itens de venda criados antes do corte cujo `tax_snapshot` não tem a alíquota. Não altera `tax_snapshot` nem a tabela de empresas. Repetir é seguro (a segunda execução devolve zero).
4. Entre o passo 3 e o deploy do backend novo, ninguém edita a alíquota na empresa (o backend antigo ainda grava nela) **nem edita vendas confirmadas**: o backend antigo reinsere os itens sem a reserva legada, e repetir o `--apply` não corrige, porque o item novo tem `created_at` depois do corte.
5. Deploy do backend (revisão obrigatória, prévia, prontidão, empresa que descarta a chave, Nero e ajuda) e, depois, do frontend (campo no controle, empresa sem o campo, calculadora sem a oferta de gravar).

**Conferência depois do deploy (só leitura, sem nomes nem CNPJs).** Com o papel `gestaonf_system` (as tabelas têm RLS forçado; um papel sem acesso devolve 0 linhas sem erro, então rode antes o `SELECT count(*) FROM nfse_tax_profiles` de sanidade, que precisa dar mais que zero):
```sql
BEGIN TRANSACTION READ ONLY;
SELECT count(*) AS controles_visiveis FROM nfse_tax_profiles;
-- 1) Revisões de empresas ME/EPP com alíquota na empresa que ainda estão sem alíquota (esperado: 0).
SELECT c.id AS company_id, count(*) AS revisoes_sem_aliquota
FROM companies c JOIN nfse_tax_profile_revisions r ON r.company_id = c.id
WHERE c.simples_national_option = '3' AND c.simples_total_tax_percent IS NOT NULL AND r.simples_total_tax_percent IS NULL
GROUP BY c.id;
-- 2) Essas empresas sem controle padrão ativo de empresa inteira (esperado: 0).
SELECT c.id AS company_id
FROM companies c
WHERE c.simples_national_option = '3' AND c.simples_total_tax_percent IS NOT NULL
  AND NOT EXISTS (SELECT 1 FROM nfse_tax_profiles p WHERE p.company_id = c.id AND p.scope = 'COMPANY' AND p.is_default AND p.status = 'ACTIVE');
-- 3) Itens de vendas anteriores ao corte, sem alíquota no snapshot e sem reserva, de empresas ME/EPP com alíquota na empresa (esperado: 0).
--    Troque <corte> pelo mesmo --items-before do passo 2. Pega os itens antigos que o preenchimento não marcou e os reinseridos por uma edição de venda
--    confirmada na janela do passo 4 (o item novo tem created_at depois do corte, mas a venda continua anterior a ele).
SELECT i.company_id, count(*) AS itens_sem_reserva
FROM sale_items i JOIN sales v ON v.company_id = i.company_id AND v.id = i.sale_id JOIN companies c ON c.id = i.company_id
WHERE c.simples_national_option = '3' AND c.simples_total_tax_percent IS NOT NULL
  AND v.created_at < '<corte>'::timestamptz AND i.legacy_simples_total_tax_percent IS NULL
  AND (i.tax_snapshot IS NULL OR i.tax_snapshot->>'simplesTotalTaxPercent' IS NULL)
GROUP BY i.company_id;
ROLLBACK;
```
Qualquer linha nos itens 1, 2 e 3 vai para o Pedro com os ids. O resultado das vendas ME/EPP novas sem controle com alíquota é a recusa `TOTAL_TAX_REQUIRED` na prévia ("Escolha na venda um controle tributário com a Alíquota do Simples Nacional (tributos aproximados). Cadastre em Fiscal › Controle de tributação."), e a prontidão avisa quando nenhum controle padrão da empresa inteira tem a alíquota.

## Chave dos certificados
- O que protege: `FISCAL_CERTIFICATE_ENCRYPTION_KEY` (32 bytes em base64) cifra os certificados A1 das empresas no banco. `FISCAL_CERTIFICATE_ENCRYPTION_KEY_ID` identifica a chave em uso (padrão `v1`).
- Rotação: definir uma nova `FISCAL_CERTIFICATE_ENCRYPTION_KEY` com um novo `FISCAL_CERTIFICATE_ENCRYPTION_KEY_ID` e manter as chaves anteriores em `FISCAL_CERTIFICATE_PREVIOUS_KEYS` (JSON `{"<id anterior>": "<chave em base64>"}`); as chaves anteriores continuam válidas para leitura.
- Onde guardar: cofre de senhas com cópia offline; nunca no repositório (`.env` está no `.gitignore`). Usar uma chave própria para o ambiente de nota real, diferente da de desenvolvimento.
- Restauração: restaurar o dump e a chave num banco isolado e rodar a prontidão fiscal até o certificado ser lido.
- Perda da chave: os clientes reenviam os certificados; XMLs e documentos não se perdem.

## Alertas `nfse_operator_alert`
Registrados pelo worker a cada 5 minutos, uma vez por ocorrência, só com IDs (`condition`, `resourceType`, `resourceId`, `companyId`).

| condition | Significado | Ação |
|---|---|---|
| DPS_UNKNOWN_EXHAUSTED | Resultado incerto e consultas automáticas esgotadas | Se a nota real estiver desligada, religar primeiro (sem ela nenhuma consulta é feita). Depois, `POST /fiscal/nfse/dps/:id/reconcile`; se persistir, consultar a DPS no Portal Nacional |
| DPS_STALE | DPS pendente há mais de 30 min (a empresa fica com "Nota travada, aguarde.") | Verificar o worker e a outbox; depois, reconciliar |
| EVENT_STALE | Cancelamento pendente há mais de 30 min | Se a nota real estiver desligada, religar primeiro. Depois, `POST /fiscal/nfse/document-events/:id/reconcile` |
| OUTBOX_FAILED | Tarefa fiscal falhou nas tentativas automáticas | DPS nunca enviada é descartada automaticamente. Tarefa cujo recurso já chegou ao destino final é encerrada na varredura seguinte. Nos demais casos, reconciliar o recurso do payload (a reconciliação cria uma tarefa nova) |

Limitação: depois de reiniciar o worker, cada ocorrência ainda ativa é registrada uma vez de novo.
