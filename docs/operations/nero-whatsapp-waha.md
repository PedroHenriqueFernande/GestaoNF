# Nero no WhatsApp via WAHA: roteiro operacional

Este roteiro cobre o transporte WAHA (engine GOWS) do Nero: configuração, as duas topologias locais, corte e retorno de
provedor, operação, limites e diagnóstico. A Meta continua como integração legada selecionável. Nada aqui provisiona
servidor, cria sessão ou pareia número por conta própria: o pareamento é sempre um ato do operador no dashboard do WAHA.

Pontos ainda não comprovados com um WhatsApp real estão marcados como **a confirmar na homologação** e listados no fim.

## 1. Princípios

- **Seleção explícita.** `WHATSAPP_PROVIDER` vale `OFF` (padrão, também quando ausente), `META` ou `WAHA`. Não existe
  fallback automático nem operação simultânea. Valor desconhecido, ou provedor escolhido com variáveis faltando, falha com erro de configuração do WhatsApp que cita só os nomes das variáveis.
- **Troca só por corte.** Mudar o provedor exige o comando de corte (seção 5), que fecha as pendências do provedor anterior
  e abre uma nova geração de ativação. Mudar só a variável não ativa nada.
- **Dashboard é o único painel administrativo.** O número central é pareado e monitorado exclusivamente no dashboard do WAHA,
  publicado em `127.0.0.1`. O GestãoNF não tem rota, tela ou botão que pareie número ou exiba QR de sessão. O QR que o cliente
  vê no GestãoNF só abre a mensagem de vínculo com o código dele.
- **Chaves separadas.** O GestãoNF usa uma chave de **sessão** (somente leitura e envio). A chave administrativa fica só com o
  operador e nunca vai a API ou worker.
- **Janela de uma hora.** Entrada e saída valem por 1 h a partir da origem (seção 8).

## 2. Variáveis

Valores sensíveis nunca entram em `compose.yaml`, `compose.waha.yaml` ou `.env.example`. Gere-os fora do repositório.

| Variável | Quem usa | Observação |
|---|---|---|
| `WHATSAPP_PROVIDER` | API, worker | `OFF`, `META` ou `WAHA` |
| `NERO_WAHA_BASE_URL` | API, worker | Origem do WAHA vista por eles. Sem credencial, consulta ou fragmento |
| `NERO_WAHA_SESSION` | API, worker | Nome da sessão (por exemplo `default`) |
| `NERO_WAHA_ACCOUNT_ID` | API, worker | Valor exato de `me.id` da sessão pareada. Uma conta diferente bloqueia o envio |
| `NERO_WAHA_DISPLAY_PHONE_NUMBER` | API, worker | Telefone central, só dígitos |
| `NERO_WAHA_API_KEY` | API, worker | Chave de sessão `read/send` |
| `NERO_WAHA_WEBHOOK_SECRET` | API, worker, WAHA | Segredo do HMAC SHA-512 do webhook. O Compose o repassa ao WAHA como `WHATSAPP_HOOK_HMAC_KEY` |
| `NERO_WAHA_PDF_KEY`, `NERO_WAHA_PDF_KEY_ID` | API, worker | AES-256 em base64 (32 bytes) e o identificador dela. Necessárias só para relatórios em PDF |
| `NERO_WAHA_PDF_MAX_BYTES`, `NERO_WAHA_PDF_TOTAL_BYTES` | API, worker | Só reduzem os tetos (25 MiB por arquivo, 250 MiB no total por ambiente) |
| `NERO_WAHA_DASHBOARD_USERNAME`, `NERO_WAHA_DASHBOARD_PASSWORD` | WAHA | Dashboard e Swagger (as mesmas credenciais, para o WAHA não gerar e imprimir as dele) |
| `NERO_WAHA_ADMIN_API_KEY` | WAHA | Chave administrativa. Prefira `sha512:<hex>` do valor real |
| `NERO_WAHA_DASHBOARD_PORT` | host | Porta publicada em `127.0.0.1` (padrão 3002) |
| `NERO_WAHA_SUBNET`, `NERO_WAHA_PRIVATE_IP` | Compose | Bridge privada do WAHA (padrão `172.31.248.0/24`, IP `.10`) |
| `NERO_WAHA_CONTAINER_BASE_URL`, `NERO_WAHA_CONTAINER_HOOK_URL` | WAHA | Só no modo API/worker no host (seção 3) |
| `NERO_WAHA_IMAGE` | Compose | Substitui a imagem fixada por digest, por exemplo no ARM64 |
| `WEB_PORT` | Compose | Porta da web no Compose completo (padrão 3001) |
| `NERO_WAHA_DEFER_MS` | só ensaios | Espera entre verificações de sessão. **Não definir em produção nem repassar pelo Compose**: vazio vira zero |

A sub-rede padrão é confirmada contra as bridges existentes: `172.29.248.0/24` do desenho original colidia com uma bridge
`172.29.0.0/16` ativa no ambiente de teste. Antes de subir, rode `docker network inspect $(docker network ls -q)` e escolha
uma faixa livre, que também não esteja em `route print`.

## 3. Topologias locais

Ambas usam o mesmo contêiner `waha` do perfil `waha`. Só o endereço de ida (API/worker até o WAHA) e o de volta (webhook) mudam.

| | API e worker no host | Compose completo |
|---|---|---|
| WAHA visto por API/worker | `http://127.0.0.1:3002` | `http://waha:3000` |
| Webhook visto pelo WAHA | `http://host.docker.internal:4030/integrations/whatsapp/waha/webhook` | `http://api:4030/integrations/whatsapp/waha/webhook` |
| `NERO_WAHA_BASE_URL` | `http://127.0.0.1:3002` | definido pelo override (não ajustar) |
| `NERO_WAHA_CONTAINER_BASE_URL` | `http://127.0.0.1:3002` | omitir (padrão `http://waha:3000`) |
| `NERO_WAHA_CONTAINER_HOOK_URL` | `http://host.docker.internal:4030/integrations/whatsapp/waha/webhook` | omitir |

A origem de `media.url` que o WAHA devolve vem de `WAHA_BASE_URL` (`NERO_WAHA_CONTAINER_BASE_URL`) e o GestãoNF só baixa mídia
dessa mesma origem, em `/api/files/{sessão}/{mensagem}`. Os dois valores precisam ser iguais.

Modo API/worker no host:

```powershell
docker compose -f compose.yaml -f compose.waha.yaml --profile waha up -d postgres redis waha
npm run db:migrate -w backend/database
npm run start -w backend          # API, em um processo
npm run worker:start -w backend   # worker, em outro processo
```

Use `start` e `worker:start`, não `dev`: o `predev` aplicaria migrations no alvo padrão. Aplique as migrations do projeto
escolhido explicitamente antes (e o corte da seção 5, com ambos parados).

Compose completo:

```powershell
docker compose -f compose.yaml -f compose.waha.yaml --profile full --profile waha up -d --build
```

O contêiner da API aplica as migrations ao subir, mas isso o torna um escritor vivo. O corte da seção 5 exige API e worker
parados **e** as migrations já aplicadas: migre antes (`npm run db:migrate -w backend/database`, o que pressupõe `docker compose ... up -d postgres` e o `DATABASE_URL` do
host apontando para `127.0.0.1:${POSTGRES_PORT}`, como no modo host), rode o corte e só então faça o
primeiro `up` do perfil `full` (ou `stop api worker` antes de cortar).

O HTTPS local exige, no WAHA, a CA confiável do certificado e um certificado com o hostname do callback. Nunca desative a
verificação TLS. No cenário HTTP local de teste, o retorno é `http`.

#### Ambiente de desenvolvimento com a API em HTTPS local (modo API/worker no host)

O WAHA chama o webhook por `https://host.docker.internal:4030/...`. Para isso funcionar sem desativar a verificação TLS:

1. **Certificado com a SAN `host.docker.internal`.** Rode `npm run https:setup`. O `backend/scripts/setup-local-https.ts` emite o
   certificado do `localhost` com as SANs `localhost`, `host.docker.internal`, `127.0.0.1` e `::1` e reemite um certificado antigo
   que não a tenha. Confirme que o seu script inclui essa SAN antes de rodar. Reinicie a API depois, para ela carregar o novo certificado.
2. **CA local confiável dentro do contêiner.** Crie um overlay local, **ignorado pelo git** (`.certs/` já está no `.gitignore`),
   por exemplo `.certs/compose.waha-dev.yaml`, que monta a CA gerada no passo anterior (`.certs/root-ca.pem`, só a parte pública)
   e aponta o Node do WAHA para ela:

   ```yaml
   services:
     waha:
       volumes:
         - ./.certs/root-ca.pem:/etc/gestaonf/root-ca.pem:ro
       environment:
         NODE_EXTRA_CA_CERTS: /etc/gestaonf/root-ca.pem
   ```

3. **URL do retorno e recriação do contêiner.** Em `.env`, `NERO_WAHA_CONTAINER_HOOK_URL=https://host.docker.internal:4030/integrations/whatsapp/waha/webhook`.
   Suba (ou recrie) só o WAHA com o overlay:

   ```powershell
   docker compose -f compose.yaml -f compose.waha.yaml -f .certs/compose.waha-dev.yaml --profile waha up -d --no-deps waha
   ```

   Mudar `WHATSAPP_HOOK_EVENTS` (ou a URL do retorno) exige **recriar** o contêiner (o comando acima) quando a sessão não tem
   webhook próprio, pois o padrão global só é lido na criação do contêiner. Com o volume `waha_sessions` preservado, a sessão volta a
   `WORKING` sozinha, sem novo QR (observado em 06/12/2026: cerca de 5 s). Se a sessão tiver webhook próprio, edite-o no dashboard (seção 4, passo 6).

Nunca copie a chave privada da CA (`root-ca-key.pem`) nem o `.env` para o contêiner ou para o repositório.

### Validação isolada (sem tocar no ambiente de desenvolvimento)

Use um projeto próprio (`-p gestaonf-nero-waha-test`), um arquivo de variáveis descartável e portas livres
(`API_PORT=14030`, `WEB_PORT=13001`, `NERO_WAHA_DASHBOARD_PORT=13002`, `API_ORIGIN`, `WEB_ORIGIN` e `VITE_API_URL`
apontando para elas, `LOCAL_HTTPS_ENABLED=false`). Nesse cenário o callback do host é
`http://host.docker.internal:14030/integrations/whatsapp/waha/webhook` e o do Compose é
`http://api:14030/integrations/whatsapp/waha/webhook`. A web do Compose precisa de `VITE_API_URL` explícito (um override
temporário `services.web.environment.VITE_API_URL`), porque a derivação automática usa a porta 4030.

```powershell
docker compose -p gestaonf-nero-waha-test --env-file .tmp-nero-waha/compose.env -f compose.yaml -f compose.waha.yaml -f .tmp-nero-waha/compose.test.yaml --profile waha config --quiet
docker compose -p gestaonf-nero-waha-test --env-file .tmp-nero-waha/compose.env -f compose.yaml -f compose.waha.yaml -f .tmp-nero-waha/compose.test.yaml --profile full --profile waha config --quiet
```

Verificações esperadas com o contêiner de pé e **sem sessão**: `docker port` mostra `127.0.0.1` e a porta reservada;
`docker network inspect` mostra o WAHA na bridge com o IP previsto; `/dashboard` e `/api/sessions` sem credencial respondem
401; `/api/sessions` com a chave administrativa responde `[]`; `/ping` responde 200 sem autenticação (é o healthcheck do
processo, não da sessão). Um cliente na mesma bridge consegue entregar um POST sintético assinado ao webhook da API
(`http://host.docker.internal:<porta>` no modo host e `http://api:<porta>` no Compose).

## 4. Primeiro uso do WAHA

1. Suba o perfil `waha`. O contêiner reinicia sozinho (`restart: unless-stopped`) e a sessão pareada vive no volume
   `waha_sessions` (`/app/.sessions`).
2. Abra `http://127.0.0.1:<NERO_WAHA_DASHBOARD_PORT>/dashboard` e entre com `NERO_WAHA_DASHBOARD_USERNAME` e
   `NERO_WAHA_DASHBOARD_PASSWORD`.
3. Crie a sessão com o nome de `NERO_WAHA_SESSION` e pareie o número central pelo QR do dashboard. **Esta etapa é do
   operador**; o GestãoNF não a executa.
4. Confirme `WORKING` e anote o valor exato de `me.id` em `NERO_WAHA_ACCOUNT_ID` (e os dígitos do telefone em
   `NERO_WAHA_DISPLAY_PHONE_NUMBER`).
5. Emita, na seção de chaves do dashboard (`/api/keys`), uma chave de sessão da sessão acima com `read` e `send` e com
   `control`, `setting`, `app` e `delete` desligados. Ela é o `NERO_WAHA_API_KEY`. Nunca use a chave administrativa aqui.
   O formato exato do pedido de emissão e o efeito de cada permissão são **a confirmar na homologação**.
6. Confira os **eventos do webhook da sessão**. O padrão global (`WHATSAPP_HOOK_EVENTS` no `compose.waha.yaml`) é
   `message,message.ack,session.status,poll.vote,poll.vote.failed`, mas a configuração de webhook **da própria sessão** pode
   sobrescrevê-lo. Uma sessão criada antes da Etapa 7 (por exemplo, a `default` de desenvolvimento) só tem os três eventos
   antigos: edite-a no dashboard (ou recrie o webhook da sessão) para listar também `poll.vote` e `poll.vote.failed`, com a
   mesma URL e o mesmo HMAC. Sem esses dois eventos, o voto na enquete não chega e a proposta só pode ser decidida pela
   resposta digitada. Reiniciar o contêiner **não** atualiza o webhook de uma sessão já salva.
7. Verifique que a mídia só é servida com chave (uma GET em `/api/files/...` sem chave deve ser recusada) antes de liberar o fluxo.

O contêiner não cria sessão sozinho e imprime QR nos logs: `WAHA_PRINT_QR=false`. `WHATSAPP_RESTART_ALL_SESSIONS=true` só
reinicia sessões que já existem (nos logs: "Restarting sessions...").

## 5. Corte e retorno de provedor

O comando não lê o `.env` do projeto: use o `DATABASE_URL` e as credenciais do **operador**, ou `--env-file` explícito.
Roteiro: pare API e worker, rode `status`, rode `activate`, ajuste `WHATSAPP_PROVIDER` nos dois e suba de novo.

```powershell
npm exec --workspace @gestaonf/api -- tsx scripts/whatsapp-cutover.ts status
npm exec --workspace @gestaonf/api -- tsx scripts/whatsapp-cutover.ts activate --provider WAHA --expected-current OFF --environment DEVELOPMENT --apply
```

(`--workspace backend` e `--workspace @gestaonf/api` funcionam igualmente: são o mesmo pacote.)

- **`activate --provider WAHA` lê a configuração do WAHA no ambiente do próprio comando** (ou no `--env-file`), não no `.env`
  do projeto: `NERO_WAHA_BASE_URL`, `NERO_WAHA_SESSION`, `NERO_WAHA_ACCOUNT_ID`, `NERO_WAHA_DISPLAY_PHONE_NUMBER`,
  `NERO_WAHA_API_KEY` e `NERO_WAHA_WEBHOOK_SECRET`, com os **mesmos valores** de API e worker (sessão e conta identificam a
  conexão). Falta de qualquer uma falha citando só o nome. `--provider META` exige as `META_*` (seção abaixo).
- **`activate` exige API e worker parados.** Ele recusa se houver saída em `SENDING` sem desfecho (aguarde a conciliação, até
  5 minutos). Os escritores antigos, se estiverem vivos, continuariam gravando na geração anterior.
- `--expected-current` precisa ser o provedor ativo (`OFF`, `META` ou `WAHA`) e `--environment` o de `NODE_ENV`.
- `status` mostra o ambiente, o provedor ativo, as conexões **legadas com pendência** e o total em `SENDING`.
- Pendências sem geração (instalação anterior à troca) só são encerradas se cada conexão for informada com
  `--legacy-connection-id <id>` (repetível), e só na primeira ativação, sem conexão ativa. Sem isso o comando falha e lista os ids.
- Ativar WAHA preserva os dados da Meta, **exige novo vínculo de cada cliente** (o cliente refaz o QR) e impede envio ou
  ingestão paralelos do legado. Voltar à Meta ou a `OFF` usa o mesmo comando com `--provider META|OFF` e o
  `--expected-current WAHA`.
- Ao terminar, o comando imprime a quantidade encerrada (fila, entradas, saídas, desafios, conversas, ações, solicitações).
  Bytes de PDF preparados da conexão anterior são apagados.

### Upgrade de uma instalação Meta existente

Sem `WHATSAPP_PROVIDER` o canal fica `OFF`. Em uma instalação que já usava a Meta, o upgrade **precisa** seguir esta ordem,
senão a Meta fica sem canal:

1. Pare API e worker.
2. Aplique as migrations (0061 em diante) **antes** do passo 3, com API e worker ainda parados:
   `npm run db:migrate -w backend/database` com o `DATABASE_URL` do ambiente. O `activate` depende dessas migrations e subir a
   API cria um escritor vivo. Se preferir migrar pelo contêiner da API, suba-o só para migrar e pare-o de novo antes do passo 3.
3. Rode `status` (lista as conexões legadas com pendência a informar) e depois
   `activate --provider META --expected-current OFF --environment <ambiente> [--legacy-connection-id <id> ...] --apply`.
   As variáveis `META_*` e `META_WHATSAPP_ENABLED=true` devem estar no ambiente do comando.
4. Defina `WHATSAPP_PROVIDER=META` em API e worker e suba os dois.

Sequência: parar API e worker, aplicar migrations, `status`, `activate ... --apply`, subir.

## 6. Operação e falhas de sessão

- **Sem vigia de reconexão automática** (decisão desta entrega). O contêiner com `restart: unless-stopped` e o volume de
  sessão restauram a sessão no reinício do WAHA e do host. A restauração automática de sessões existentes é **a confirmar na
  homologação** (a variável de início é `WHATSAPP_RESTART_ALL_SESSIONS`).
- Enquanto a sessão não estiver `WORKING` (ou a conta divergir de `NERO_WAHA_ACCOUNT_ID`), o GestãoNF **adia** o envio sem
  criar tentativa e o repete a cada 15 s, por até 1 h desde a origem. Passado o prazo a saída é cancelada
  (`DELIVERY_EXPIRED`). Nada é enviado fora de ordem.
- **`FAILED` ou `STOPPED` persistente exige ação manual no dashboard.** Use **Restart** da sessão. **Logout + Start** só se
  houver novo pareamento (o logout invalida o pareamento no aparelho). Depois confirme `WORKING` e a conta.
- Reiniciar só o contêiner (`docker compose restart waha` ou `up -d` com a mesma configuração) preserva a sessão.
  **Nunca** apague o volume `waha_sessions` sem querer parear de novo.
- O dashboard e a API do WAHA ficam só em loopback. Acesso remoto, só por túnel privado (por exemplo SSH).

## 7. Limites

| Item | Limite |
|---|---|
| Webhook | Corpo de até 256 KiB; HMAC SHA-512 sobre os bytes recebidos; eventos usados: `message`, `message.ack`, `session.status`, `poll.vote`, `poll.vote.failed` (votos usam o mesmo HMAC) |
| Resposta do WAHA lida pelo GestãoNF | 64 KiB |
| PDF de relatório | 25 MiB por arquivo e 250 MiB no total por ambiente, cifrado (AES-256-GCM) no PostgreSQL por até 1 h e apagado no desfecho |
| Corpo de `sendFile` (base64) | Limite efetivo do WAHA **a confirmar na homologação** |
| Mídia temporária do WAHA | 180 s, em `tmpfs` de 256 MiB (`WHATSAPP_FILES_LIFETIME`) |
| Áudio | `NERO_AUDIO_MAX_SECONDS`, `NERO_AUDIO_MAX_BYTES`, `NERO_AUDIO_DAILY_MINUTES` |

## 8. Janela de uma hora e códigos de encerramento

Toda resposta herda o prazo da entrada de origem: **uma hora** desde o horário original (o menor entre o do WAHA e o do
recebimento). Vence quando a idade **alcança** 1 h.

- Entrada com mais de 1 h não é respondida: `INBOUND_EXPIRED` (em `whatsapp_inbox_events.processing_error`).
- Resposta cuja origem passou de 1 h não é enviada: saída `CANCELED` com `DELIVERY_EXPIRED`.
- PDF preparado vencido (ou chave PDF ausente até o prazo): saída `CANCELED` com `STAGING_EXPIRED`, sem envio.
- **Chave PDF ausente ou mal formatada** no momento do despacho não é falha terminal: o envio é adiado até o prazo da saída e
  os bytes são preservados. Restaurar `NERO_WAHA_PDF_KEY` e reiniciar o worker faz o envio sair. Chave de outro
  identificador (`KEY_MISMATCH`) ou bytes corrompidos são terminais (`WAHA_STAGING_UNAVAILABLE`).
- `IDENTITY_EXPIRED` (identidade não resolvida a tempo), `CHAT_NOT_DIRECT` (grupo), `LID_UNMAPPED` (sem telefone para o
  `@lid`) e `ALIAS_CONFLICT` encerram a entrada sem resposta.

## 9. Identidade

O WAHA pode entregar o remetente como telefone ou como `@lid`. O GestãoNF só concede acesso quando prova a correspondência
com um vínculo confirmado. Um endereço nunca é aceito por parecer o telefone.

**Conflito de identidade (`ALIAS_CONFLICT`).** Ocorre quando o `@lid` do remetente já está ligado a outro telefone, ou quando
o vínculo do telefone já tem outro `@lid` ativo. A entrada é encerrada sem acesso e sem resposta. O titular só recupera o
acesso **desvinculando e vinculando de novo** o número (QR novo no GestãoNF): a nova confirmação é a revalidação. Não corrija
isso editando aliases no banco.

## 10. Diagnóstico de `UNKNOWN`

Uma saída entra em `UNKNOWN` quando uma tentativa de envio começou, o POST pode ter saído e não há desfecho por cinco minutos
(`WAHA_DELIVERY_UNCONFIRMED`). O GestãoNF **nunca reenvia** uma saída em `UNKNOWN`: pode já ter chegado.

```sql
SELECT m.id, m.status, m.failure_reason, m.created_at, a.attempt, a.outcome, a.provider_error_code, a.started_at
FROM whatsapp_outbound_messages m LEFT JOIN whatsapp_send_attempts a ON a.outbound_message_id = m.id
WHERE m.status = 'UNKNOWN' ORDER BY m.created_at DESC LIMIT 50;
```

- Um ACK posterior (`message.ack`) com o ID da mensagem corrige o `UNKNOWN` para `SENT`/`DELIVERED`/`READ` sozinho.
- Sem ACK, confira no aparelho do número central se a mensagem saiu. Se não saiu, peça ao cliente que repita o pedido: o
  GestãoNF não cria nova saída para ele.
- Saídas encadeadas atrás de um `UNKNOWN` são canceladas (`PREDECESSOR_UNKNOWN`) para não chegar fora de ordem.
- Causas comuns: queda da sessão durante o POST, tempo esgotado entre API e WAHA, reinício do worker no meio da chamada.

## 11. Segredos, chaves e backup

- Gere cada segredo com um gerador criptográfico e guarde fora do repositório. Nunca imprima em logs ou tickets.
- `NERO_WAHA_WEBHOOK_SECRET`: troque nos dois lados (API/worker e `WHATSAPP_HOOK_HMAC_KEY` do WAHA) e reinicie ambos.
  Eventos assinados com o segredo antigo recebem 401 e o WAHA os reenvia (política de retentativas do Compose).
- `NERO_WAHA_API_KEY`: emita a nova no dashboard, atualize API/worker, depois revogue a antiga.
- `NERO_WAHA_PDF_KEY`: PDFs vivem no máximo 1 h. Troque com a fila de documentos vazia e mude também `NERO_WAHA_PDF_KEY_ID`.
- **Backup da sessão** (o volume guarda o pareamento): pare o WAHA e copie o volume.

```powershell
docker compose -f compose.yaml -f compose.waha.yaml --profile waha stop waha
docker run --rm -v gestaonf_waha_sessions:/data:ro -v ${PWD}:/backup alpine tar czf /backup/waha-sessions.tgz -C /data .
docker compose -f compose.yaml -f compose.waha.yaml --profile waha start waha
```

  O arquivo contém material de pareamento: trate como segredo (cifrado, acesso restrito, fora do repositório).

## 12. Limpeza sem perder a sessão

- `docker compose ... down` **sem** `-v` remove contêineres e rede e preserva `waha_sessions`. `down -v` e
  `docker volume rm` apagam o pareamento.
- Em testes, use sempre um projeto próprio (`-p`) para que o volume e a rede de teste nunca sejam os do ambiente real.
- A mídia temporária está em `tmpfs`: some ao parar o contêiner.
- Dados do GestãoNF (PDFs preparados, entradas, saídas) são limpos pelas rotinas do worker (varredura a cada 5 minutos); não
  há limpeza manual de banco a fazer.

## 13. Produção futura (nada é provisionado nesta entrega)

- VPS dedicada ao WAHA, sem outros serviços.
- Acesso administrativo (dashboard, SSH) privado: túnel ou VPN, nunca porta pública.
- Meça o IP público **de saída dentro do contêiner** (não no host) para IPv4 e para IPv6 habilitado, e repita a medida depois
  de cada reboot. O IP do WhatsApp Web deve ser estável.
- Se o IP público do WAHA tiver de ser diferente do principal da VPS, isso depende de um segundo endereço fornecido pelo
  provedor e de verificar SNAT e roteamento do Docker
  ([saída Docker](https://docs.docker.com/engine/network/port-publishing/#masquerade-or-snat-for-outgoing-packets)).
- Webhook em HTTPS com certificado de CA confiável no WAHA e hostname do certificado igual ao do callback.

## 14. Pendências de homologação real (A8)

Só a homologação com um número de teste pareado comprova: pareamento e `WORKING`; `me.id` versus `NERO_WAHA_ACCOUNT_ID`;
`from` com sufixo de dispositivo; `lids/{lid}` para contato não salvo; `from` dos ACKs; JSON real de mídia e a origem de
`media.url` (`http://waha:3000` versus `localhost`); o padrão `/api/files/...`; o `id` devolvido pelo `sendFile`; o limite do
corpo base64; os nomes exatos das variáveis de início automático de sessão do WAHA; e a emissão da chave de sessão com
permissões restritas. Da Etapa 7, também: o formato real do voto (`me.id` no envelope, `poll.id` igual ao ID devolvido pelo
`sendPoll`, `vote.from` como `@lid`, unidade de `vote.timestamp`, ID do voto ao trocar a opção), **se chega um evento
`message` para o voto** e se o `replyTo.id` vem preenchido ao citar o resumo e a enquete. Divergência nos três primeiros
volta ao Arquiteto antes de qualquer ajuste; citação sem ID só reapresenta a proposta. Até lá, A8 permanece pendente.

## 15. Decisão da proposta: enquete e resposta digitada

No WAHA a proposta do Nero chega como **duas mensagens**: o resumo em texto (sem comando nem código) e, logo depois, a enquete
"Posso gravar?" com as opções `Confirmar`, `Corrigir` e `Cancelar` (opção única). A enquete só é enviada depois de o resumo ter
saído e só enquanto a proposta continuar pendente e no prazo; senão a saída termina `CANCELED` (`PREDECESSOR_NOT_SENT`,
`PREDECESSOR_UNKNOWN` ou `PROPOSAL_CLOSED`). Na Meta, nada muda: os botões continuam e uma enquete nunca é enviada por lá.

- **Voto.** `poll.vote` com a opção escolhida decide a proposta. A primeira decisão vence: trocar o voto depois não regrava.
  `poll.vote.failed` (o WhatsApp não conseguiu ler o voto) reapresenta a proposta.
- **Resposta digitada.** Só o vocabulário fechado decide: `sim`, `ok`, `pode`, `confirmar`, `confirmo`, `confirma`, `grava`,
  `gravar`, `pode gravar`, `pode confirmar`, `pode lançar`, `pode salvar`, `sim pode gravar` (confirmam); `cancelar`, `cancela`,
  `cancelo`, `não`, `não grava`, `deixa pra lá`, `esquece` (cancelam); `corrigir`, `corrige`, `quero corrigir` (corrigem).
  Caixa, acento, pontuação final e emojis de polegar, "feito" ou oração no fim são ignorados. Outras frases ("beleza", "pode
  ser", "sim, mas muda o valor") vão ao modelo e nada é gravado.
- **Condições da resposta digitada.** A mensagem precisa estar sozinha na rajada e ser texto; a proposta, pendente e no prazo;
  o resumo, entregue (`SENT`, `DELIVERED` ou `READ`) antes do horário da mensagem; e nenhuma outra fala do Nero pode ter vindo
  depois da proposta, a menos que a mensagem **cite** o resumo, a enquete ou o texto com código. Fora disso a proposta é
  reapresentada (resumo e nova enquete).
- **"ok" e o vínculo.** Com um vínculo de empresa pendente de confirmação no GestãoNF, "ok" segue o fluxo do vínculo (orientação
  para confirmar na tela) e **não** decide a proposta.
- **Reapresentação.** No máximo **3 enquetes** por proposta. Depois da terceira, ou se uma enquete terminar `FAILED`, o último
  recurso é um texto com os comandos `CONFIRMAR <código>`, `CORRIGIR <código>` e `CANCELAR <código>`. O código só existe nesse
  recurso e na mensagem enviada: no banco fica só o hash. Com o código já enviado, o Nero não manda outro.
- **Logs.** Eventos `waha_poll_*` (`waha_poll_vote_unmatched`, `waha_poll_vote_failed`, `waha_poll_code_fallback`) e
  `waha_typed_decision_refused` (com o motivo: `NOT_SEEN`, `NOT_LAST`, `QUOTE_MISMATCH`, `NOT_PENDING`) trazem só o ID interno
  da proposta e o motivo, nunca o texto, o código, o telefone ou o rótulo da opção.
- **O que se guarda de um voto.** Apenas o ID da enquete, o verbo e se a leitura falhou. As opções recebidas e o corpo de uma
  mensagem citada nunca são gravados; de uma citação guarda-se só o ID.
