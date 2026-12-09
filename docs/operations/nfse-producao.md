# NFS-e: nota real (produção)

## Quando usar
Ativação da emissão real (tpAmb 1), reversão, chave dos certificados e resposta aos alertas `nfse_operator_alert`.
Escopo: competências até 12/2026 (a partir de 01/01/2027 a emissão é bloqueada até a adequação ao IBS/CBS).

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
