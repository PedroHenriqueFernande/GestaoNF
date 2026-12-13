# Módulo de cobrança (planos e Pix Automático via Asaas)

Spec: "Planos e Cobrança". Preço único de R$ 249,00 por empresa ao mês (`PLAN_PRICE_CENTS`, só no servidor). Tudo que fala com o Asaas passa por `AsaasClient`.

## Mapa dos arquivos

| Arquivo | O que faz |
|---|---|
| `billing.config.ts` | Lê o ambiente (`readBillingConfig`, `readWebhookToken`); falha fechado e cita só os nomes das variáveis. |
| `billing.tokens.ts` | Tokens `BILLING_CONFIG` e `ASAAS_CLIENT` (à parte para os serviços não importarem o módulo). |
| `asaas.client.ts` | Única fronteira HTTP com o Asaas e único lugar dos nomes de campo dele (inclusive os do corpo do webhook). |
| `billing-calendar.ts` | Datas puras de São Paulo: vencimento, âncora, carência, perdão, cancelamento, período creditado. |
| `billing-standing.ts` | Situação exibida do plano (`planStanding`), `payNowAllowed`, `periodDebitMode`. |
| `billing-clock.ts` | `applyPlanClock`: única transição por relógio (perdão e cancelamento); `enqueueEffect` e `planEvent`. |
| `billing-payment.ts` | `applyPayment`: única função que escreve `PAID` (primeiro pagamento, mensalidade, mês antigo, duplicidade). |
| `billing-views.ts` | `ChargeView`, `PlanView` e o bloco `billing` de `GET /companies`. |
| `billing-checkout.service.ts` | Checkout, "Pagar agora", `issueCharge` (fase com o Asaas) e `getCharge`. |
| `billing-plans.service.ts` | Lista, cancelar e desfazer o cancelamento. |
| `billing-webhook.controller.ts` | `POST /billing/asaas/webhook`: público, token em tempo constante, só grava na inbox. |
| `billing-webhook.service.ts` | `receive` (inbox) e `process` (GET do recurso e efeito local; backoff e `billing_inbox_stuck`). |
| `billing-effects.service.ts` | Efeitos externos pendentes (`billing_effects`), com consulta antes de repetir. |
| `billing-alerts.ts` | `raiseBillingAlert`: log de erro mais e-mail pela outbox, na transação do fato. |
| `billing-owner.ts` | Titularidade do plano (404 para quem não pertence, `ACCOUNT_OWNER_REQUIRED` para membro) e `ownedAccountOfCompany`; devolvem a contratação do fluxo. |
| `billing-context.ts` | `runAsPlanJob` (workers) e `runAsAccountOwner` (rotas do titular): único arquivo do billing que fixa `accountIds` no contexto de RLS. |
| `billing-errors.ts` | Exceções com código estável. |
| `billing.schemas.ts`, `billing.controller.ts`, `billing.module.ts` | Contratos HTTP e registro. |

## Onde está cada regra

- Datas, vencimentos e período creditado: `billing-calendar`.
- Situação exibida e "Pagar agora": `billing-standing`.
- Acesso (Operacional, Só leitura, Travado): `accounts/account-policy` (predicados SQL), com o teste de equivalência contra `planStanding`.
- Quitação, duplicidade, restauração e mês antigo: `billing-payment`.
- Perdão e cancelamento por relógio: `billing-clock`.

Invariantes: lock plano antes de cobrança; nenhuma chamada ao Asaas dentro de transação; `CREATING` é gravado antes de toda criação no Asaas; `AsaasUncertain` leva a `UNKNOWN` e nunca a recriação; o corpo do webhook nunca é a verdade (o GET do recurso é).

## Variáveis de ambiente

| Variável | Uso |
|---|---|
| `BILLING_ENABLED` | `true` liga o módulo. Desligado (padrão), ver abaixo. |
| `ASAAS_API_KEY` | Chave da conta Asaas (sandbox ou produção). Nunca em log. |
| `ASAAS_BASE_URL` | `https://api-sandbox.asaas.com/v3` ou `https://api.asaas.com/v3`. |
| `ASAAS_WEBHOOK_TOKEN` | Pelo menos 32 caracteres; confere o header `asaas-access-token`. |
| `BILLING_ALERT_EMAIL` | Destino dos alertas operacionais. |
| `BILLING_PIX_AUTOMATIC_ENABLED` | `true` (padrão) usa a Jornada 3; `false` é a reserva (abaixo). |

## BILLING_ENABLED=false

`GET /billing/offer` e `POST /billing/asaas/webhook` respondem (o webhook só exige `ASAAS_WEBHOOK_TOKEN`; os eventos esperam como `PENDING` na inbox até os workers ligarem). Checkout, "Pagar agora", planos, cobrança, cancelar e desfazer respondem 503 `BILLING_DISABLED`. O acesso das empresas continua vindo dos planos no banco.

## Reserva: BILLING_PIX_AUTOMATIC_ENABLED=false

Sem Pix Automático, o checkout e o "Pagar agora" criam uma cobrança Pix comum (`createPayment` e depois `pixQrCode`), sem autorização e sem débito automático. O QR dura meses (sem contagem regressiva). A cobrança `FALLBACK` (recusa de agendamento) usa a mesma trilha.

## Acesso ao banco (decisão F2 e E19)

As 7 tabelas de billing seguem pendentes no catálogo de RLS (Spec Planos 11.6), mas `companies`, `company_users` e `accounts` estão sob RLS com FORCE (Spec RLS 01). Todo fluxo que toca nelas roda com contexto: as rotas do titular em `runAsAccountOwner` (usuário com a contratação), o webhook, os efeitos e a emissão da cobrança em `runAsPlanJob` (job com a contratação e a empresa do plano). O titular é conferido por recurso (`billing-owner`, `getCharge`); quem não é titular nem tem vínculo recebe 404, o membro recebe 403. A pergunta "o usuário tem alguma empresa operacional?" usa a função `app_user_has_operational_company` (0084), espelho de `companyOperational`. O pagamento recebido nunca é recusado: acima do limite de 10 empresas do usuário a empresa nasce e sai o alerta `billing_company_limit_exceeded`.

## Plano Liberado (EXEMPT)

O Pedro concede e retira o Liberado por SQL, pelas funções da migration 0084: `billing_set_exempt(plan_id, motivo)`, `billing_end_exemption(plan_id)` e `billing_allow_tax_id_exception(plan_id)` (CPF por exceção, RN-06a). O módulo nunca cria nem remove Liberado; plano EXEMPT responde `NOTHING_TO_PAY` e `CANNOT_CANCEL`.

## Regra de logs

Nenhum log, mensagem de erro ou alerta leva chave, token, CNPJ completo, payload Pix ou corpo de webhook. Só ids (`planId`, `chargeId`, `providerEventId`), tipos de evento e códigos de recusa.
