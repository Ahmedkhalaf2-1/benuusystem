-- «تصفير بيانات النظام» write guard (additive: one function + statement triggers).
--
-- The reset locks every business table, then records system_settings
-- 'data_reset'.lockedAt = clock_timestamp() before truncating. A write whose
-- transaction began before that moment (it was in flight or queued behind the
-- reset) must not land after the reset commits, so these triggers refuse any
-- INSERT/UPDATE in a transaction that started before the last reset lock.
-- The reset itself sets app.system_reset = 'on' for its own statements.

CREATE OR REPLACE FUNCTION refuse_pre_reset_write() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  cutoff timestamptz;
BEGIN
  IF current_setting('app.system_reset', true) = 'on' THEN
    RETURN NULL;
  END IF;
  SELECT (value->>'lockedAt')::timestamptz INTO cutoff FROM system_settings WHERE key = 'data_reset';
  IF cutoff IS NOT NULL AND now() < cutoff THEN
    RAISE EXCEPTION 'SYSTEM_RESET_STALE_WRITE: transaction started before the data reset';
  END IF;
  RETURN NULL;
END
$$;

DO $$
DECLARE
  t text;
BEGIN
  FOR t IN
    SELECT tablename FROM pg_tables
    WHERE schemaname = 'public'
      AND tablename NOT IN ('_prisma_migrations', 'users', 'sessions', 'login_attempts', 'audit_logs', 'departments', 'warehouses',
        'option_values', 'workflow_templates', 'workflow_template_stages', 'financial_accounts', 'expense_categories',
        'finance_settings', 'work_kind_settings', 'counters', 'system_settings')
  LOOP
    EXECUTE format('DROP TRIGGER IF EXISTS reset_write_guard ON %I', t);
    EXECUTE format('CREATE TRIGGER reset_write_guard BEFORE INSERT OR UPDATE ON %I FOR EACH STATEMENT EXECUTE FUNCTION refuse_pre_reset_write()', t);
  END LOOP;
END
$$;
