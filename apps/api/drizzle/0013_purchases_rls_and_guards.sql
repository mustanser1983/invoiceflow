-- 0013_purchases_rls_and_guards: RLS, grants and locks for purchase bills, supplier payments
-- and expenses. Needs human review.

-- PUR-002 / integrity rule 4: a supplier's invoice number can be posted once. Drafts may
-- clash (the API warns); void bills free the number again.
CREATE UNIQUE INDEX purchase_bills_supplier_invoice_key
  ON purchase_bills (tenant_id, supplier_id, lower(supplier_invoice_number))
  WHERE supplier_invoice_number IS NOT NULL AND status NOT IN ('draft', 'void');
--> statement-breakpoint

GRANT SELECT, INSERT, UPDATE, DELETE ON purchase_bills, purchase_items, expenses TO invoiceflow_app;
--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE ON supplier_payments TO invoiceflow_app;
--> statement-breakpoint
GRANT SELECT, INSERT ON supplier_payment_allocations TO invoiceflow_app;
--> statement-breakpoint
GRANT UPDATE (reversed_at) ON supplier_payment_allocations TO invoiceflow_app;
--> statement-breakpoint

ALTER TABLE purchase_bills ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY tenant_isolation ON purchase_bills FOR ALL TO invoiceflow_app
  USING (tenant_id = app.tenant_id()) WITH CHECK (tenant_id = app.tenant_id());
--> statement-breakpoint
ALTER TABLE purchase_items ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY tenant_isolation ON purchase_items FOR ALL TO invoiceflow_app
  USING (tenant_id = app.tenant_id()) WITH CHECK (tenant_id = app.tenant_id());
--> statement-breakpoint
ALTER TABLE supplier_payments ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY tenant_isolation ON supplier_payments FOR ALL TO invoiceflow_app
  USING (tenant_id = app.tenant_id()) WITH CHECK (tenant_id = app.tenant_id());
--> statement-breakpoint
ALTER TABLE supplier_payment_allocations ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY tenant_isolation ON supplier_payment_allocations FOR ALL TO invoiceflow_app
  USING (tenant_id = app.tenant_id()) WITH CHECK (tenant_id = app.tenant_id());
--> statement-breakpoint
ALTER TABLE expenses ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY tenant_isolation ON expenses FOR ALL TO invoiceflow_app
  USING (tenant_id = app.tenant_id()) WITH CHECK (tenant_id = app.tenant_id());
--> statement-breakpoint

-- Bills: once posted, only payment and void columns change; totals must match the lines at
-- posting; posted bills can't be deleted.
CREATE OR REPLACE FUNCTION app.guard_purchase_bill() RETURNS trigger
  LANGUAGE plpgsql AS $$
DECLARE
  mutable text[] := ARRAY['status', 'amount_paid', 'balance_due', 'voided_at', 'voided_by',
                          'void_reason', 'updated_at', 'version'];
  line_totals record;
BEGIN
  IF TG_OP = 'DELETE' THEN
    IF OLD.status <> 'draft' THEN
      RAISE EXCEPTION 'A posted bill cannot be deleted; void it instead' USING ERRCODE = '55000';
    END IF;
    RETURN OLD;
  END IF;
  IF OLD.status <> 'draft'
     AND (to_jsonb(NEW) - mutable) IS DISTINCT FROM (to_jsonb(OLD) - mutable) THEN
    RAISE EXCEPTION 'A posted bill cannot be changed' USING ERRCODE = '55000';
  END IF;
  IF OLD.status = 'draft' AND NEW.status <> 'draft' THEN
    SELECT count(*) AS n, coalesce(sum(line_total), 0) AS total, coalesce(sum(tax_amount), 0) AS tax
      INTO line_totals FROM public.purchase_items WHERE purchase_bill_id = NEW.id;
    IF line_totals.n = 0 OR line_totals.total <> NEW.total_amount OR line_totals.tax <> NEW.tax_amount THEN
      RAISE EXCEPTION 'Bill totals do not match its lines' USING ERRCODE = '23514',
        CONSTRAINT = 'purchase_bills_lines_reconcile';
    END IF;
  END IF;
  RETURN NEW;
END
$$;
--> statement-breakpoint
CREATE TRIGGER purchase_bills_guard BEFORE UPDATE OR DELETE ON purchase_bills
  FOR EACH ROW EXECUTE FUNCTION app.guard_purchase_bill();
--> statement-breakpoint

-- Lines of any document can only change while it is a draft (now also purchase_items).
CREATE OR REPLACE FUNCTION app.guard_document_lines() RETURNS trigger
  LANGUAGE plpgsql AS $$
DECLARE
  parent_status text;
  row_data record;
BEGIN
  row_data := CASE WHEN TG_OP = 'DELETE' THEN OLD ELSE NEW END;
  IF TG_TABLE_NAME = 'invoice_items' THEN
    SELECT status INTO parent_status FROM public.invoices WHERE id = row_data.invoice_id;
  ELSIF TG_TABLE_NAME = 'purchase_items' THEN
    SELECT status INTO parent_status FROM public.purchase_bills WHERE id = row_data.purchase_bill_id;
  ELSE
    SELECT status INTO parent_status FROM public.quotations WHERE id = row_data.quotation_id;
  END IF;
  IF parent_status IS NOT NULL AND parent_status <> 'draft' THEN
    RAISE EXCEPTION 'Lines of a % document cannot be changed', parent_status
      USING ERRCODE = '55000';
  END IF;
  RETURN row_data;
END
$$;
--> statement-breakpoint
CREATE TRIGGER purchase_items_guard BEFORE INSERT OR UPDATE OR DELETE ON purchase_items
  FOR EACH ROW EXECUTE FUNCTION app.guard_document_lines();
--> statement-breakpoint

-- Expenses: once posted, only void columns change; never deleted.
CREATE OR REPLACE FUNCTION app.guard_expense() RETURNS trigger
  LANGUAGE plpgsql AS $$
DECLARE
  mutable text[] := ARRAY['status', 'voided_at', 'voided_by', 'void_reason', 'updated_at', 'version'];
BEGIN
  IF TG_OP = 'DELETE' THEN
    IF OLD.status <> 'draft' THEN
      RAISE EXCEPTION 'A posted expense cannot be deleted; void it instead' USING ERRCODE = '55000';
    END IF;
    RETURN OLD;
  END IF;
  IF OLD.status = 'void' THEN
    RAISE EXCEPTION 'A void expense cannot be changed' USING ERRCODE = '55000';
  END IF;
  IF OLD.status <> 'draft'
     AND (to_jsonb(NEW) - mutable) IS DISTINCT FROM (to_jsonb(OLD) - mutable) THEN
    RAISE EXCEPTION 'A posted expense cannot be changed' USING ERRCODE = '55000';
  END IF;
  RETURN NEW;
END
$$;
--> statement-breakpoint
CREATE TRIGGER expenses_guard BEFORE UPDATE OR DELETE ON expenses
  FOR EACH ROW EXECUTE FUNCTION app.guard_expense();
--> statement-breakpoint

-- Supplier payments behave like receipts (PUR-006).
CREATE OR REPLACE FUNCTION app.guard_supplier_payment() RETURNS trigger
  LANGUAGE plpgsql AS $$
DECLARE
  mutable text[] := ARRAY['allocated_amount', 'unallocated_amount', 'status', 'voided_at',
                          'voided_by', 'void_reason', 'updated_at'];
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'Supplier payments cannot be deleted; void them instead' USING ERRCODE = '55000';
  END IF;
  IF OLD.status = 'void' THEN
    RAISE EXCEPTION 'A void supplier payment cannot be changed' USING ERRCODE = '55000';
  END IF;
  IF (to_jsonb(NEW) - mutable) IS DISTINCT FROM (to_jsonb(OLD) - mutable) THEN
    RAISE EXCEPTION 'A posted supplier payment cannot be changed' USING ERRCODE = '55000';
  END IF;
  RETURN NEW;
END
$$;
--> statement-breakpoint
CREATE TRIGGER supplier_payments_guard BEFORE UPDATE OR DELETE ON supplier_payments
  FOR EACH ROW EXECUTE FUNCTION app.guard_supplier_payment();
--> statement-breakpoint

GRANT EXECUTE ON FUNCTION app.guard_purchase_bill(), app.guard_expense(),
  app.guard_supplier_payment(), app.guard_document_lines() TO invoiceflow_app;
--> statement-breakpoint

CREATE TRIGGER purchase_bills_touch_updated_at BEFORE UPDATE ON purchase_bills
  FOR EACH ROW EXECUTE FUNCTION app.touch_updated_at();
--> statement-breakpoint
CREATE TRIGGER supplier_payments_touch_updated_at BEFORE UPDATE ON supplier_payments
  FOR EACH ROW EXECUTE FUNCTION app.touch_updated_at();
--> statement-breakpoint
CREATE TRIGGER expenses_touch_updated_at BEFORE UPDATE ON expenses
  FOR EACH ROW EXECUTE FUNCTION app.touch_updated_at();
