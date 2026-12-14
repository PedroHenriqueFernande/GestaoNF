-- Spec RLS 03, R7b: JIT desligado no banco. A policy `= ANY (InitPlan)` não tem estimativa, infla o custo dos planos e faz o JIT
-- (jit_above_cost) disparar em consultas curtas: +160 ms medidos no ledger do financeiro. Vale para sessões novas.
-- Reversão: ALTER DATABASE <banco> RESET jit (independente da 0088).
DO $$ BEGIN EXECUTE format('ALTER DATABASE %I SET jit = off', current_database()); END $$;
