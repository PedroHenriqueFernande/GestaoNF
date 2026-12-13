CREATE TABLE "billing_charges" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"plan_id" uuid NOT NULL,
	"period_due_date" date NOT NULL,
	"kind" varchar(16) NOT NULL,
	"status" varchar(24) NOT NULL,
	"amount_cents" integer NOT NULL,
	"asaas_payment_id" varchar(40),
	"asaas_authorization_id" varchar(64),
	"asaas_instruction_id" varchar(64),
	"retry_count" smallint DEFAULT 0 NOT NULL,
	"next_retry_date" date,
	"qr_payload" text,
	"qr_expires_at" timestamp with time zone,
	"paid_at" timestamp with time zone,
	"payment_date" date,
	"duplicate_of_charge_id" uuid,
	"request_key" varchar(200),
	"request_hash" char(64),
	"requested_by_user_id" uuid,
	"last_error" text,
	"version" integer DEFAULT 1 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "billing_charges_asaas_payment_uq" UNIQUE("asaas_payment_id"),
	CONSTRAINT "billing_charges_kind_chk" CHECK ("billing_charges"."kind" IN ('FIRST','MANUAL','AUTOMATIC','FALLBACK')),
	CONSTRAINT "billing_charges_status_chk" CHECK ("billing_charges"."status" IN ('CREATING','UNKNOWN','AWAITING_PAYMENT','EXPIRED','FORGIVING','FORGIVEN','PAID','CANCELED','FAILED','DUPLICATE_REFUNDING','REFUNDED','REFUND_FAILED')),
	CONSTRAINT "billing_charges_amount_chk" CHECK ("billing_charges"."amount_cents" = 24900),
	CONSTRAINT "billing_charges_retry_chk" CHECK ("billing_charges"."retry_count" BETWEEN 0 AND 3),
	CONSTRAINT "billing_charges_request_chk" CHECK (("billing_charges"."request_key" IS NULL) = ("billing_charges"."request_hash" IS NULL)),
	CONSTRAINT "billing_charges_paid_chk" CHECK ("billing_charges"."status" <> 'PAID' OR ("billing_charges"."paid_at" IS NOT NULL AND "billing_charges"."asaas_payment_id" IS NOT NULL))
);
--> statement-breakpoint
CREATE TABLE "billing_effects" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"plan_id" uuid NOT NULL,
	"charge_id" uuid,
	"type" varchar(32) NOT NULL,
	"payload" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"state" varchar(16) DEFAULT 'PENDING' NOT NULL,
	"attempts" integer DEFAULT 0 NOT NULL,
	"available_at" timestamp with time zone DEFAULT now() NOT NULL,
	"completed_at" timestamp with time zone,
	"last_error" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "billing_effects_type_chk" CHECK ("billing_effects"."type" IN ('DELETE_PAYMENT','CANCEL_AUTHORIZATION','REFUND_PAYMENT','REQUEST_RETRY','CREATE_INSTRUCTION')),
	CONSTRAINT "billing_effects_state_chk" CHECK ("billing_effects"."state" IN ('PENDING','DONE','FAILED')),
	CONSTRAINT "billing_effects_attempts_chk" CHECK ("billing_effects"."attempts" >= 0)
);
--> statement-breakpoint
CREATE TABLE "billing_pix_authorizations" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"plan_id" uuid NOT NULL,
	"charge_id" uuid NOT NULL,
	"asaas_authorization_id" varchar(64),
	"contract_id" varchar(35) NOT NULL,
	"status" varchar(16) NOT NULL,
	"start_date" date NOT NULL,
	"cancellation_reason" varchar(80),
	"activated_at" timestamp with time zone,
	"ended_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "billing_pix_authorizations_asaas_uq" UNIQUE("asaas_authorization_id"),
	CONSTRAINT "billing_pix_authorizations_contract_uq" UNIQUE("contract_id"),
	CONSTRAINT "billing_pix_authorizations_status_chk" CHECK ("billing_pix_authorizations"."status" IN ('CREATING','UNKNOWN','CREATED','ACTIVE','REFUSED','CANCELLED','EXPIRED'))
);
--> statement-breakpoint
CREATE TABLE "billing_plan_events" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"plan_id" uuid NOT NULL,
	"charge_id" uuid,
	"event_type" varchar(60) NOT NULL,
	"actor" varchar(16) NOT NULL,
	"actor_user_id" uuid,
	"data" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "billing_plan_events_actor_chk" CHECK ("billing_plan_events"."actor" IN ('USER','SYSTEM','WEBHOOK','SQL')),
	CONSTRAINT "billing_plan_events_actor_user_chk" CHECK ("billing_plan_events"."actor" <> 'USER' OR "billing_plan_events"."actor_user_id" IS NOT NULL)
);
--> statement-breakpoint
CREATE TABLE "billing_webhook_events" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"provider_event_id" varchar(80) NOT NULL,
	"event_type" varchar(80) NOT NULL,
	"resource_type" varchar(16) NOT NULL,
	"resource_id" varchar(64),
	"payload" jsonb NOT NULL,
	"state" varchar(16) DEFAULT 'PENDING' NOT NULL,
	"attempts" integer DEFAULT 0 NOT NULL,
	"next_attempt_at" timestamp with time zone DEFAULT now() NOT NULL,
	"processed_at" timestamp with time zone,
	"last_error" text,
	"received_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "billing_webhook_events_provider_event_uq" UNIQUE("provider_event_id"),
	CONSTRAINT "billing_webhook_events_state_chk" CHECK ("billing_webhook_events"."state" IN ('PENDING','PROCESSED','IGNORED','FAILED')),
	CONSTRAINT "billing_webhook_events_resource_chk" CHECK ("billing_webhook_events"."resource_type" IN ('PAYMENT','AUTHORIZATION','INSTRUCTION','OTHER')),
	CONSTRAINT "billing_webhook_events_attempts_chk" CHECK ("billing_webhook_events"."attempts" >= 0)
);
--> statement-breakpoint
CREATE TABLE "company_plans" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"account_id" uuid NOT NULL,
	"company_id" uuid,
	"tax_id" varchar(14),
	"tax_id_exception" boolean DEFAULT false NOT NULL,
	"requested_trade_name" varchar(200),
	"state" varchar(16) NOT NULL,
	"debit_mode" varchar(16) DEFAULT 'MANUAL' NOT NULL,
	"anchor_day" smallint,
	"paid_through_date" date,
	"current_due_date" date,
	"access_until" timestamp with time zone,
	"ends_at" timestamp with time zone,
	"cancel_requested_at" timestamp with time zone,
	"cancel_requested_by" uuid,
	"canceled_at" timestamp with time zone,
	"expired_at" timestamp with time zone,
	"exempt_reason" text,
	"asaas_customer_id" varchar(40),
	"active_authorization_id" uuid,
	"created_by_user_id" uuid NOT NULL,
	"request_key" varchar(200),
	"request_hash" char(64),
	"version" integer DEFAULT 1 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "company_plans_asaas_customer_uq" UNIQUE("asaas_customer_id"),
	CONSTRAINT "company_plans_request_uq" UNIQUE("created_by_user_id","request_key"),
	CONSTRAINT "company_plans_state_chk" CHECK ("company_plans"."state" IN ('PENDING','ACTIVE','EXEMPT','CANCELED','EXPIRED')),
	CONSTRAINT "company_plans_debit_mode_chk" CHECK ("company_plans"."debit_mode" IN ('AUTOMATIC','MANUAL')),
	CONSTRAINT "company_plans_anchor_day_chk" CHECK ("company_plans"."anchor_day" IS NULL OR "company_plans"."anchor_day" BETWEEN 1 AND 31),
	CONSTRAINT "company_plans_tax_id_chk" CHECK ("company_plans"."tax_id" IS NULL OR "company_plans"."tax_id" ~ '^[A-Z0-9]{12}[0-9]{2}$' OR "company_plans"."tax_id" ~ '^[0-9]{11}$'),
	CONSTRAINT "company_plans_tax_id_required_chk" CHECK ("company_plans"."tax_id" IS NOT NULL OR "company_plans"."state" = 'EXEMPT'),
	CONSTRAINT "company_plans_pending_name_chk" CHECK ("company_plans"."state" <> 'PENDING' OR "company_plans"."company_id" IS NOT NULL OR coalesce(length(btrim("company_plans"."requested_trade_name")), 0) > 0),
	CONSTRAINT "company_plans_active_chk" CHECK ("company_plans"."state" <> 'ACTIVE' OR ("company_plans"."anchor_day" IS NOT NULL AND "company_plans"."paid_through_date" IS NOT NULL AND "company_plans"."current_due_date" IS NOT NULL AND "company_plans"."access_until" IS NOT NULL AND "company_plans"."debit_mode" IS NOT NULL)),
	CONSTRAINT "company_plans_canceled_chk" CHECK ("company_plans"."state" <> 'CANCELED' OR "company_plans"."canceled_at" IS NOT NULL),
	CONSTRAINT "company_plans_due_chk" CHECK ("company_plans"."current_due_date" >= "company_plans"."paid_through_date"),
	CONSTRAINT "company_plans_request_chk" CHECK (("company_plans"."request_key" IS NULL) = ("company_plans"."request_hash" IS NULL))
);
--> statement-breakpoint
ALTER TABLE "account_subscriptions" DROP CONSTRAINT "account_subscriptions_source_chk";--> statement-breakpoint
ALTER TABLE "account_subscriptions" DROP CONSTRAINT "account_subscriptions_period_chk";--> statement-breakpoint
ALTER TABLE "email_messages" DROP CONSTRAINT "email_messages_account_purpose_chk";--> statement-breakpoint
ALTER TABLE "billing_charges" ADD CONSTRAINT "billing_charges_plan_id_company_plans_id_fk" FOREIGN KEY ("plan_id") REFERENCES "public"."company_plans"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "billing_charges" ADD CONSTRAINT "billing_charges_duplicate_of_charge_id_billing_charges_id_fk" FOREIGN KEY ("duplicate_of_charge_id") REFERENCES "public"."billing_charges"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "billing_charges" ADD CONSTRAINT "billing_charges_requested_by_user_id_users_id_fk" FOREIGN KEY ("requested_by_user_id") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "billing_effects" ADD CONSTRAINT "billing_effects_plan_id_company_plans_id_fk" FOREIGN KEY ("plan_id") REFERENCES "public"."company_plans"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "billing_effects" ADD CONSTRAINT "billing_effects_charge_id_billing_charges_id_fk" FOREIGN KEY ("charge_id") REFERENCES "public"."billing_charges"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "billing_pix_authorizations" ADD CONSTRAINT "billing_pix_authorizations_plan_id_company_plans_id_fk" FOREIGN KEY ("plan_id") REFERENCES "public"."company_plans"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "billing_pix_authorizations" ADD CONSTRAINT "billing_pix_authorizations_charge_id_billing_charges_id_fk" FOREIGN KEY ("charge_id") REFERENCES "public"."billing_charges"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "billing_plan_events" ADD CONSTRAINT "billing_plan_events_plan_id_company_plans_id_fk" FOREIGN KEY ("plan_id") REFERENCES "public"."company_plans"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "billing_plan_events" ADD CONSTRAINT "billing_plan_events_charge_id_billing_charges_id_fk" FOREIGN KEY ("charge_id") REFERENCES "public"."billing_charges"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "billing_plan_events" ADD CONSTRAINT "billing_plan_events_actor_user_id_users_id_fk" FOREIGN KEY ("actor_user_id") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "company_plans" ADD CONSTRAINT "company_plans_account_id_accounts_id_fk" FOREIGN KEY ("account_id") REFERENCES "public"."accounts"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "company_plans" ADD CONSTRAINT "company_plans_cancel_requested_by_users_id_fk" FOREIGN KEY ("cancel_requested_by") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "company_plans" ADD CONSTRAINT "company_plans_active_authorization_id_billing_pix_authorizations_id_fk" FOREIGN KEY ("active_authorization_id") REFERENCES "public"."billing_pix_authorizations"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "company_plans" ADD CONSTRAINT "company_plans_created_by_user_id_users_id_fk" FOREIGN KEY ("created_by_user_id") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "company_plans" ADD CONSTRAINT "company_plans_company_fk" FOREIGN KEY ("account_id","company_id") REFERENCES "public"."companies"("account_id","id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "billing_charges_open_period_uq" ON "billing_charges" USING btree ("plan_id","period_due_date") WHERE "billing_charges"."status" IN ('CREATING','UNKNOWN','AWAITING_PAYMENT');--> statement-breakpoint
CREATE UNIQUE INDEX "billing_charges_paid_period_uq" ON "billing_charges" USING btree ("plan_id","period_due_date") WHERE "billing_charges"."status" = 'PAID';--> statement-breakpoint
CREATE UNIQUE INDEX "billing_charges_request_uq" ON "billing_charges" USING btree ("plan_id","request_key") WHERE "billing_charges"."request_key" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "billing_charges_status_updated_idx" ON "billing_charges" USING btree ("status","updated_at");--> statement-breakpoint
CREATE INDEX "billing_charges_status_retry_idx" ON "billing_charges" USING btree ("status","next_retry_date");--> statement-breakpoint
CREATE UNIQUE INDEX "billing_effects_pending_uq" ON "billing_effects" USING btree ("type","charge_id") WHERE "billing_effects"."state" = 'PENDING';--> statement-breakpoint
CREATE INDEX "billing_effects_dispatch_idx" ON "billing_effects" USING btree ("state","available_at");--> statement-breakpoint
CREATE UNIQUE INDEX "billing_pix_authorizations_plan_active_uq" ON "billing_pix_authorizations" USING btree ("plan_id") WHERE "billing_pix_authorizations"."status" = 'ACTIVE';--> statement-breakpoint
CREATE INDEX "billing_pix_authorizations_plan_idx" ON "billing_pix_authorizations" USING btree ("plan_id");--> statement-breakpoint
CREATE INDEX "billing_plan_events_plan_idx" ON "billing_plan_events" USING btree ("plan_id","created_at");--> statement-breakpoint
CREATE INDEX "billing_webhook_events_dispatch_idx" ON "billing_webhook_events" USING btree ("state","next_attempt_at");--> statement-breakpoint
CREATE INDEX "billing_webhook_events_retention_idx" ON "billing_webhook_events" USING btree ("state","processed_at");--> statement-breakpoint
CREATE UNIQUE INDEX "company_plans_company_current_uq" ON "company_plans" USING btree ("company_id") WHERE "company_plans"."state" IN ('PENDING','ACTIVE','EXEMPT');--> statement-breakpoint
CREATE UNIQUE INDEX "company_plans_tax_id_current_uq" ON "company_plans" USING btree ("tax_id") WHERE "company_plans"."state" IN ('PENDING','ACTIVE','EXEMPT') AND NOT "company_plans"."tax_id_exception";--> statement-breakpoint
CREATE INDEX "company_plans_company_idx" ON "company_plans" USING btree ("company_id");--> statement-breakpoint
CREATE INDEX "company_plans_account_idx" ON "company_plans" USING btree ("account_id");--> statement-breakpoint
CREATE INDEX "company_plans_due_idx" ON "company_plans" USING btree ("state","current_due_date");--> statement-breakpoint
CREATE INDEX "company_plans_ends_idx" ON "company_plans" USING btree ("state","ends_at");--> statement-breakpoint
CREATE INDEX "company_plans_created_idx" ON "company_plans" USING btree ("state","created_at");--> statement-breakpoint
ALTER TABLE "account_subscriptions" ADD CONSTRAINT "account_subscriptions_source_chk" CHECK ("account_subscriptions"."source" IN ('PENDING','LEGACY_DEV','BILLING','MANUAL','PLANS'));--> statement-breakpoint
ALTER TABLE "account_subscriptions" ADD CONSTRAINT "account_subscriptions_period_chk" CHECK ("account_subscriptions"."status" <> 'ACTIVE' OR "account_subscriptions"."source" IN ('LEGACY_DEV','PLANS') OR "account_subscriptions"."current_period_ends_at" IS NOT NULL);--> statement-breakpoint
ALTER TABLE "email_messages" ADD CONSTRAINT "email_messages_account_purpose_chk" CHECK (("email_messages"."company_id" IS NULL) = ("email_messages"."purpose" IN ('SIGNUP_CODE','SIGNUP_EXISTING_ACCOUNT','PASSWORD_RESET','PASSWORD_CHANGED','BILLING_ALERT')));
--> statement-breakpoint
-- Spec Planos e Cobrança 16, itens 2 e 3: documento repetido vira exceção; empresa PF leva o CPF para o plano
-- (decisão do Pedro em 10/12/2026: só CNPJ no checkout, mas o banco aceita CPF para exceções). A lista sai no log do deploy.
DO $$
DECLARE r record;
BEGIN
  FOR r IN SELECT tax_id, string_agg(id::text, ', ' ORDER BY id) AS ids FROM companies
           WHERE tax_id IS NOT NULL GROUP BY tax_id HAVING count(*) > 1 LOOP
    RAISE NOTICE 'billing 0084: documento % repetido nas empresas %; planos com tax_id_exception', r.tax_id, r.ids;
  END LOOP;
  FOR r IN SELECT id FROM companies WHERE kind = 'PF' LOOP
    RAISE NOTICE 'billing 0084: empresa PF % migrada com CPF no plano (exceção ao só CNPJ)', r.id;
  END LOOP;
END $$;
--> statement-breakpoint
-- Spec Planos 11.6 (E19), RLS 01 R6: com FORCE o dono também passa pelo RLS de accounts; o backfill abaixo e as funções DEFINER leem a tabela como dono.
DO $$
DECLARE o text;
BEGIN
  SELECT pg_get_userbyid(c.relowner) INTO o FROM pg_class c WHERE c.oid = 'public.accounts'::regclass;
  EXECUTE format('CREATE POLICY %I ON public.accounts FOR SELECT TO %I USING (true)', 'accounts_owner_definer', o);
END $$;
--> statement-breakpoint
-- RN-22: toda empresa existente, ativa ou inativa, começa Liberado; o titular da contratação é o criador.
INSERT INTO company_plans (account_id, company_id, tax_id, tax_id_exception, state, exempt_reason, created_by_user_id)
SELECT c.account_id, c.id,
       c.tax_id,
       c.tax_id IS NOT NULL AND count(*) OVER (PARTITION BY c.tax_id) > 1,
       'EXEMPT', 'Migração: empresa existente antes da cobrança', a.owner_user_id
FROM companies c JOIN accounts a ON a.id = c.account_id;
--> statement-breakpoint
INSERT INTO billing_plan_events (plan_id, event_type, actor, data)
SELECT id, 'MIGRATED_EXEMPT', 'SQL', '{}'::jsonb FROM company_plans;
--> statement-breakpoint
-- Conferência do backfill: sob FORCE sem policy ele inseria 0 planos sem erro; agora aborta a migration se faltar plano.
DO $$
DECLARE v_companies bigint; v_plans bigint;
BEGIN
  SELECT count(*) INTO v_companies FROM companies;
  SELECT count(*) INTO v_plans FROM company_plans;
  IF v_plans <> v_companies THEN
    RAISE EXCEPTION 'billing 0084: backfill incompleto (% empresas, % planos)', v_companies, v_plans;
  END IF;
END $$;
--> statement-breakpoint
-- RN-23 (Spec Planos 11.2, E19): o usuário tem alguma empresa operacional entre todos os vínculos? DEFINER, porque o contexto de usuário
-- só enxerga as empresas do escopo. Espelha companyOperational (accounts/account-policy.ts), garantido por billing-access-equivalence.test.ts.
CREATE FUNCTION public.app_user_has_operational_company(p_user_id uuid, p_at timestamptz DEFAULT now()) RETURNS boolean
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, public AS $$
BEGIN
  PERFORM public.app_context_kind();
  RETURN EXISTS (
    SELECT 1 FROM public.company_users ou
      JOIN public.companies ac ON ac.id = ou.company_id
      JOIN public.accounts aa ON aa.id = ac.account_id
      JOIN public.company_plans cp ON cp.company_id = ac.id AND cp.account_id = ac.account_id
    WHERE ou.user_id = p_user_id AND ou.status = 'ACTIVE' AND ac.status = 'ACTIVE' AND aa.status = 'ACTIVE'
      AND (cp.state = 'EXEMPT' OR (cp.state = 'ACTIVE' AND p_at < cp.access_until AND (cp.ends_at IS NULL OR p_at < cp.ends_at))));
END $$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION public.app_user_has_operational_company(uuid, timestamptz) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION public.app_user_has_operational_company(uuid, timestamptz) TO gestaonf_app;
--> statement-breakpoint
-- Histórico imutável (Spec 7): o catálogo de RLS exige DML para os papéis, então a guarda é o trigger.
CREATE OR REPLACE FUNCTION billing_plan_events_immutable() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'billing_plan_events é imutável' USING ERRCODE = '23514';
END $$;
--> statement-breakpoint
CREATE TRIGGER billing_plan_events_immutable_trg BEFORE UPDATE OR DELETE ON billing_plan_events
  FOR EACH ROW EXECUTE FUNCTION billing_plan_events_immutable();
--> statement-breakpoint
-- RN-20: Liberado, definido pelo Pedro. O job cancela a autorização ativa no Asaas.
CREATE OR REPLACE FUNCTION billing_set_exempt(p_plan_id uuid, p_reason text) RETURNS void LANGUAGE plpgsql SECURITY INVOKER AS $$
DECLARE v_plan company_plans%ROWTYPE;
BEGIN
  IF coalesce(btrim(p_reason), '') = '' THEN
    RAISE EXCEPTION 'Informe o motivo da liberação' USING ERRCODE = '22023';
  END IF;
  SELECT * INTO v_plan FROM company_plans WHERE id = p_plan_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Plano % não encontrado', p_plan_id USING ERRCODE = 'P0002'; END IF;
  IF v_plan.state NOT IN ('ACTIVE', 'PENDING') THEN
    RAISE EXCEPTION 'Só plano ACTIVE ou PENDING pode ser liberado (estado atual: %)', v_plan.state USING ERRCODE = '22023';
  END IF;
  IF v_plan.company_id IS NULL THEN
    RAISE EXCEPTION 'Plano pendente sem empresa: aguarde o 1º pagamento antes de liberar' USING ERRCODE = '22023';
  END IF;
  UPDATE company_plans SET state = 'EXEMPT', exempt_reason = p_reason, ends_at = NULL, cancel_requested_at = NULL,
    cancel_requested_by = NULL, version = version + 1, updated_at = now() WHERE id = p_plan_id;
  INSERT INTO billing_plan_events (plan_id, event_type, actor, data)
  VALUES (p_plan_id, 'EXEMPT_SET', 'SQL', jsonb_build_object('reason', p_reason, 'previousState', v_plan.state));
END $$;
--> statement-breakpoint
-- RN-21: sai de Liberado com D = hoje (SP), Pix manual e âncora no dia de hoje.
CREATE OR REPLACE FUNCTION billing_end_exemption(p_plan_id uuid) RETURNS void LANGUAGE plpgsql SECURITY INVOKER AS $$
DECLARE
  v_plan company_plans%ROWTYPE;
  v_today date := (now() AT TIME ZONE 'America/Sao_Paulo')::date;
BEGIN
  SELECT * INTO v_plan FROM company_plans WHERE id = p_plan_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Plano % não encontrado', p_plan_id USING ERRCODE = 'P0002'; END IF;
  IF v_plan.state <> 'EXEMPT' THEN
    RAISE EXCEPTION 'Só plano EXEMPT pode sair da liberação (estado atual: %)', v_plan.state USING ERRCODE = '22023';
  END IF;
  IF v_plan.tax_id IS NULL THEN
    RAISE EXCEPTION 'Plano sem CNPJ: preencha o CNPJ da empresa antes de encerrar a liberação' USING ERRCODE = '22023';
  END IF;
  UPDATE company_plans SET state = 'ACTIVE', debit_mode = 'MANUAL', anchor_day = extract(day FROM v_today)::smallint,
    paid_through_date = v_today, current_due_date = v_today,
    access_until = (v_today + 6)::timestamp AT TIME ZONE 'America/Sao_Paulo',
    ends_at = NULL, exempt_reason = NULL, version = version + 1, updated_at = now() WHERE id = p_plan_id;
  INSERT INTO billing_plan_events (plan_id, event_type, actor, data)
  VALUES (p_plan_id, 'EXEMPTION_ENDED', 'SQL', jsonb_build_object('dueDate', v_today));
END $$;
--> statement-breakpoint
-- RN-06: exceção de CNPJ pelo suporte.
CREATE OR REPLACE FUNCTION billing_allow_tax_id_exception(p_plan_id uuid) RETURNS void LANGUAGE plpgsql SECURITY INVOKER AS $$
BEGIN
  UPDATE company_plans SET tax_id_exception = true, version = version + 1, updated_at = now() WHERE id = p_plan_id;
  IF NOT FOUND THEN RAISE EXCEPTION 'Plano % não encontrado', p_plan_id USING ERRCODE = 'P0002'; END IF;
  INSERT INTO billing_plan_events (plan_id, event_type, actor, data) VALUES (p_plan_id, 'TAX_ID_EXCEPTION_ALLOWED', 'SQL', '{}'::jsonb);
END $$;
--> statement-breakpoint
-- Só o dono do banco (o Pedro) executa: os papéis da aplicação têm DML nas tabelas e não podem chegar a estas funções.
REVOKE EXECUTE ON FUNCTION billing_set_exempt(uuid, text), billing_end_exemption(uuid), billing_allow_tax_id_exception(uuid) FROM PUBLIC;
