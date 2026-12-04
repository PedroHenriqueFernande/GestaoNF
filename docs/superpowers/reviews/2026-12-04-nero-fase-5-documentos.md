# Nero Fase 5 Documentos — retomada de 04/12/2026

## Resultado final

**Implementação aprovada na revisão independente integrada em ambiente isolado, sem bloqueios de código restantes.** A homologação com WhatsApp/Meta/R2 reais permanece pendente por escolha expressa de Pedro. Não houve commit nem implantação dos serviços. Após o fechamento, Pedro autorizou aplicar as migrations no PostgreSQL local do Docker; execução registrada abaixo.

- Suíte completa com todos os deltas finais e temporários ainda presentes: **308 aprovados / 12 ignorados**, 27 arquivos aprovados / 2 ignorados, exit 0. Os 12 ignorados são avaliações com modelo real desabilitadas por padrão.
- Revisor independente: **104/104** na rodada final de cinco arquivos; uma rodada anterior de oito arquivos passou **105/105**, incluindo domínio de arquivos, retenção e o teste permanente de R2.
- Provas próprias do Revisor: duplicatas no backfill incremental `0059` sem reassociação; recusa e memória únicas após interrupção; escolha explícita e automática por texto/botão/áudio antes/depois do armazenamento; erros de PDF sem diagnóstico cru; editor recusando versão antiga com anexo preservado.
- Tipos de todos os quatro workspaces, `db:check`, `permissions:test` (3/3) e `git diff --check` aprovados. O backend foi novamente verificado após o último delta de áudio.
- Avaliação com modelo real e dados sintéticos: **6/6**; Meta/R2 simulados. Nenhum teste automatizado chamou Meta/R2 reais.
- Limpeza autorizada após aprovação e suíte final: removidos os dez arquivos temporários de documentos/retenção e os seis scripts de revisão do scratchpad. Nenhum `test-results`/`coverage` foi encontrado nessa execução. Mantidos os testes permanentes, helpers e arquivos de outras funcionalidades, inclusive os temporários do plano de vendas.
- Plan atualizado com **133 passos comprovados marcados**, incluindo aprovação, suíte e limpeza. A Task 3.9, Step 4 continua aberta. Passos TDD históricos sem evidência e pré-condições antigas não foram inventados.

A conferência residual após remover os temporários está registrada no fim deste relatório. As seções seguintes preservam o diagnóstico e as rodadas de revisão para continuidade.

## Escopo e estado de partida

Continuação do plano aprovado `GestãoNF - Nero Fase 5 Documentos - Plan.md` e da Spec correspondente, no Obsidian. A implementação anterior estava no working tree da branch `main`, junto às alterações do plano de vendas do Nero. Todas essas alterações foram preservadas, sem commit.

O diagnóstico inicial encontrou 79 falhas, 190 testes aprovados e 12 ignorados na suíte backend. A causa dominante era a ausência da migration de `media_conversation_id` e `media_ordinal`, já usados pelo schema e pelo serviço de mídia. O typecheck de todos os workspaces passou nessa primeira conferência.

## Correções desta retomada

- Migration aditiva `0059_nero_media_ordinals`, snapshot e journal: persiste os apelidos por conversa e evento. O preenchimento dos dados anteriores preserva o número do marcador publicado; não recalcula posições após a retenção.
- Leitura do histórico e do pedido pendente revalida a origem para impedir que conteúdo vencido ou redigido volte ao modelo.
- Memórias de armazenamento de mídia ficam associadas ao evento de origem, sujeitas à mesma proteção.
- Testes temporários verificam atualização dos dados anteriores, estabilidade de apelidos e integração com o fluxo de confirmação. A limpeza ocorrerá após aprovação independente.
- Errata pontual de planejamento validada pelo Arquiteto e salva na Spec §6 / Plan Tasks 3.2 e 3.6: a recusa de excesso passa a “Recebi muitos arquivos de uma vez. Mande os arquivos restantes depois.”, sem afirmar uma gravação ainda não concluída e sem mudar o limite configurado.

## Evidências já obtidas

- Cinco arquivos focados de documentos: 78/78 testes aprovados após as correções.
- Avaliação com modelo real e dados sintéticos: 6/6 cenários aprovados, com Meta e R2 simulados. Comando: `NERO_LIVE_EVAL=1 npm run test -w @gestaonf/api -- tests/nero-docs-eval.live.test.ts` (PowerShell: definir a variável no processo antes do comando).
- Permissões: 3/3 testes aprovados.
- `db:check` e `git diff --check`: sem erros na conferência inicial da migration nova.
- Geração local representativa de PDF com 5.000 linhas sintéticas de serviços fechados: 383.481 bytes, 179 páginas, leitura válida pelo pdf-lib. Essa medida não é um limite superior de tamanho nem comprova envio pela Meta.
- Suíte completa antes dos deltas da revisão: 283 testes aprovados / 12 ignorados, 27 arquivos aprovados / 2 ignorados. Retenção adicional: 4 casos; domínio de arquivos: 8 casos; teste permanente `r2-final-object`: 3/3. Backend e banco com typecheck aprovado.
- O Revisor reproduziu com banco isolado o conflito `409 / VERSION_CONFLICT` do editor de rascunho com versão antiga e `attachmentIds=[]`: a versão nova e o anexo do Nero foram preservados. Também conferiu o caminho de reconciliação do frontend por leitura.

## Rodada de correções da revisão integrada

Achados importantes de implementação, reproduzidos independentemente pelo Revisor e encaminhados ao mesmo Implementador:

1. Mídia pendente não era armazenada na ativação automática da única empresa remanescente. Cobrir texto, botão válido, botão revogado seguido de retomada e recuperação após ativação já persistida.
2. O preenchimento da migration `0059` falhava com apelidos legados duplicados. A correção mantém os números reservados, recusa ambiguidades antes de filtrar origens vencidas e impede qualquer remapeamento para outro arquivo. Mídias ambíguas pendentes devem receber orientação para reenviar, sem download.
3. Erros de envio de `DOCUMENT` herdavam diagnósticos crus do provedor nas tentativas, motivo de falha, outbox e exceção da fila. Sanitizar esses destinos preservando códigos, situações e retentativas.

A revisão também identificou a frase de excesso como achado menor de planejamento, tratada pela errata acima. A aprovação final depende da revalidação dos deltas; a suíte aprovada anteriormente não comprova essas correções.

Na primeira re-revisão, os três achados acima foram reproduzidos novamente e considerados corrigidos. O Revisor executou 105 testes focados aprovados e todos os typechecks. A suíte completa do Implementador nessa rodada passou com 295 aprovados / 12 ignorados; uma variante adicional por botão foi testada separadamente.

Um achado importante adicional de recuperação foi então reproduzido: interrupção após persistir `REJECTED` e antes de enfileirar o aviso podia terminar sem resposta na retomada. O mesmo problema ocorria na escolha legítima de empresa já persistida antes da interrupção, tanto por texto quanto por botão. A correção em curso reconstitui recusas persistidas, grava os eventos cobertos no mesmo commit da saída para deduplicação e identifica atomicamente a entrada que escolheu a empresa, sem aceitar um clique antigo arbitrário como novo pedido. Os testes incluem interrupções antes/depois do armazenamento, deduplicação de recusas e estabilidade do histórico.

A re-revisão dessa rodada passou em 97/97 testes independentes. As provas próprias do Revisor confirmaram aviso e memória únicos no replay simples e quatro variantes de seleção explícita interrompida (texto/botão, antes/depois do armazenamento). Permaneceu a variante equivalente de seleção automática quando só resta uma empresa elegível: a origem da escolha ainda precisava ser gravada atomicamente com a ativação para que o mesmo evento fosse retomado, sem consumir texto comum nem botão de empresa revogada. Esse delta foi encaminhado ao mesmo Implementador.

Após a interrupção por falta de créditos dos agentes, Pedro pediu continuidade e marcação do Plan. As mesmas threads de Implementador e Revisor foram retomadas. O Plan recebeu marcações dos passos comprovados e uma seção de estado; conferência real, aprovação final e limpeza continuam abertas. As sequências TDD históricas sem evidência não foram inventadas.

## Fechamento e pendência de homologação

- Correções e revisão independente concluídas; nenhuma pendência de código conhecida na revisão.
- Testes e artefatos temporários da Fase 5 removidos após aprovação, com arquivos de outras funcionalidades preservados.
- Conferência manual com WhatsApp/Meta/R2 reais: **pendente por escolha expressa de Pedro nesta sessão**. A Task 3.9, Step 4 não está concluída. A implementação pode ser revisada offline; a liberação com integrações reais ainda depende dessa conferência.

Nenhuma migration foi aplicada ao banco normal da aplicação nesta retomada; as verificações usam bancos temporários isolados. A nota geral `GestãoNF - Nero.md` do Obsidian foi preservada, conforme o plano.

Na implantação futura, parar os dispatchers/workers antigos antes de ativar o produtor novo, conforme a errata das Tasks 2.4 e 2.7: ambos vivem no processo worker e versões antigas não respeitam a dependência entre as saídas. Não houve implantação nesta sessão.

Divergência documental conhecida: a nota geral do Nero no Obsidian ainda descreve a Fase 5 como planejada e inclui envio de PDF da nota fiscal. A Spec ativa e o código atual deixam esse envio fora do escopo. A nota geral não foi editada, conforme a restrição do Plan.

## Conferência após a limpeza

- `npm run backend:test`: **192 aprovados / 6 ignorados**, 20 arquivos aprovados / 1 ignorado, exit 0. A redução corresponde à remoção dos temporários da Fase 5; os seis ignorados restantes pertencem à avaliação opcional de vendas.
- `npm run typecheck`: frontend, backend, banco e permissões sem erros.
- `npm run db:check`: aprovado.
- `git -c core.safecrlf=false -c core.whitespace=cr-at-eol diff --check`: exit 0, sem erros de whitespace. As opções valem só para esse comando e respeitam os finais de linha CRLF do Windows; não alteram a configuração persistida nem os arquivos.
- Nenhum `nero-docs-*` ou `nero-retention.test.ts` restante em `backend/tests`; scratchpad da revisão removido. `r2-final-object.test.ts` e temporários do plano de vendas preservados.
- Plan: 133 caixas marcadas e 19 abertas. Das abertas, uma é a homologação real da Task 3.9; as demais registram sequência TDD/pré-condições históricas sem evidência desta retomada, conforme a nota de progresso. Elas não representam bloqueios de código identificados pelo Revisor.

## Aplicação no PostgreSQL local do Docker

Por pedido explícito de Pedro após a entrega, foi executado `npm run db:migrate` contra o banco `gestaonf` no container `gestaonf-postgres-1`, acessado por `127.0.0.1:5173`. O alvo foi conferido com as variáveis do Compose, sem expor credenciais.

- O banco já tinha as migrations até a `0058`; somente `0059_nero_media_ordinals` estava pendente.
- Execução aprovada, exit 0. Verificação posterior: **60 migrations registradas, zero pendentes**, hash da última correspondente ao arquivo atual, duas colunas novas, índice e duas constraints da `0059` presentes.
- PostgreSQL e Redis permaneceram saudáveis. Nenhum reset de volume ou exclusão de dados foi executado.
- Foi identificada divergência preexistente entre o hash registrado e o arquivo atual da `0041_account_member_permissions`. O registro histórico não foi adulterado e a migration antiga não foi reexecutada; isso não impediu aplicar a `0059`.

As menções anteriores a não aplicar no banco normal descrevem a fase de implementação/testes, antes desta autorização adicional. A homologação real de WhatsApp/Meta/R2 continua pendente.
