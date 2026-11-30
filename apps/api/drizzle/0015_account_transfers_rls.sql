-- 0015_account_transfers_rls: RLS and guard for transfers between a business's own accounts.
-- Needs human review.

GRANT SELECT, INSERT, UPDATE ON account_transfers TO invoiceflow_app;
--> statement-breakpoint

ALTER TABLE account_transfers ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY tenant_isolation ON account_transfers FOR ALL TO invoiceflow_app
  USING (tenant_id = app.tenant_id()) WITH CHECK (tenant_id = app.tenant_id());
--> statement-breakpoint

-- A transfer is posted when created; afterwards only the void fields can change, a void
-- transfer can't change at all, and transfers are never deleted.
CREATE OR REPLACE FUNCTION app.guard_transfer() RETURNS trigger
  LANGUAGE plpgsql AS $$
DECLARE
  mutable text[] := ARRAY['status', 'voided_at', 'voided_by', 'void_reason', 'updated_at'];
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'Transfers cannot be deleted; void them instead' USING ERRCODE = '55000';
  END IF;
  IF OLD.status = 'void' THEN
    RAISE EXCEPTION 'A void transfer cannot be changed' USING ERRCODE = '55000';
  END IF;
  IF (to_jsonb(NEW) - mutable) IS DISTINCT FROM (to_jsonb(OLD) - mutable) THEN
    RAISE EXCEPTION 'A posted transfer cannot be changed' USING ERRCODE = '55000';
  END IF;
  RETURN NEW;
END
$$;
--> statement-breakpoint
CREATE TRIGGER account_transfers_guard BEFORE UPDATE OR DELETE ON account_transfers
  FOR EACH ROW EXECUTE FUNCTION app.guard_transfer();
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION app.guard_transfer() TO invoiceflow_app;
--> statement-breakpoint
CREATE TRIGGER account_transfers_touch_updated_at BEFORE UPDATE ON account_transfers
  FOR EACH ROW EXECUTE FUNCTION app.touch_updated_at();
