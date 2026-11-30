-- 0011_banking_receipts_rls: RLS and guards for bank/cash accounts, bank transactions,
-- receipts and allocations. Needs human review.

-- Integrity rule 10: a document posts to the bank once per movement type.
CREATE UNIQUE INDEX bank_transactions_source_key
  ON bank_transactions (tenant_id, source_type, source_id, transaction_type)
  WHERE source_type IS NOT NULL;
--> statement-breakpoint

GRANT SELECT, INSERT, UPDATE ON bank_accounts, receipts TO invoiceflow_app;
--> statement-breakpoint
-- Bank transactions are append-only: corrections are reversal rows.
GRANT SELECT, INSERT ON bank_transactions TO invoiceflow_app;
--> statement-breakpoint
-- Allocations are never deleted; voiding a receipt stamps reversed_at.
GRANT SELECT, INSERT ON receipt_allocations TO invoiceflow_app;
--> statement-breakpoint
GRANT UPDATE (reversed_at) ON receipt_allocations TO invoiceflow_app;
--> statement-breakpoint

ALTER TABLE bank_accounts ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY tenant_isolation ON bank_accounts FOR ALL TO invoiceflow_app
  USING (tenant_id = app.tenant_id()) WITH CHECK (tenant_id = app.tenant_id());
--> statement-breakpoint
ALTER TABLE bank_transactions ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY tenant_isolation ON bank_transactions FOR ALL TO invoiceflow_app
  USING (tenant_id = app.tenant_id()) WITH CHECK (tenant_id = app.tenant_id());
--> statement-breakpoint
ALTER TABLE receipts ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY tenant_isolation ON receipts FOR ALL TO invoiceflow_app
  USING (tenant_id = app.tenant_id()) WITH CHECK (tenant_id = app.tenant_id());
--> statement-breakpoint
ALTER TABLE receipt_allocations ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY tenant_isolation ON receipt_allocations FOR ALL TO invoiceflow_app
  USING (tenant_id = app.tenant_id()) WITH CHECK (tenant_id = app.tenant_id());
--> statement-breakpoint

-- Receipts (RCP-009): once posted, only the allocation counter and void fields can change,
-- a void receipt can't change at all, and receipts are never deleted.
CREATE OR REPLACE FUNCTION app.guard_receipt() RETURNS trigger
  LANGUAGE plpgsql AS $$
DECLARE
  mutable text[] := ARRAY['allocated_amount', 'unallocated_amount', 'status', 'voided_at',
                          'voided_by', 'void_reason', 'updated_at'];
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'Receipts cannot be deleted; void them instead' USING ERRCODE = '55000';
  END IF;
  IF OLD.status = 'void' THEN
    RAISE EXCEPTION 'A void receipt cannot be changed' USING ERRCODE = '55000';
  END IF;
  IF (to_jsonb(NEW) - mutable) IS DISTINCT FROM (to_jsonb(OLD) - mutable) THEN
    RAISE EXCEPTION 'A posted receipt cannot be changed' USING ERRCODE = '55000';
  END IF;
  RETURN NEW;
END
$$;
--> statement-breakpoint
CREATE TRIGGER receipts_guard BEFORE UPDATE OR DELETE ON receipts
  FOR EACH ROW EXECUTE FUNCTION app.guard_receipt();
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION app.guard_receipt() TO invoiceflow_app;
--> statement-breakpoint

CREATE TRIGGER bank_accounts_touch_updated_at BEFORE UPDATE ON bank_accounts
  FOR EACH ROW EXECUTE FUNCTION app.touch_updated_at();
--> statement-breakpoint
CREATE TRIGGER receipts_touch_updated_at BEFORE UPDATE ON receipts
  FOR EACH ROW EXECUTE FUNCTION app.touch_updated_at();
--> statement-breakpoint

-- TEN-010: every business gets a Cash account. Back-fill existing tenants; new tenants get one
-- on creation (keep in sync with tenants.service.ts).
INSERT INTO bank_accounts (tenant_id, account_name, account_type, opening_balance_date)
SELECT id, 'Cash', 'cash', (created_at AT TIME ZONE timezone)::date FROM tenants
ON CONFLICT DO NOTHING;
