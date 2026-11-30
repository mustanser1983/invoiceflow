-- 0009_sales_rls_and_locks: RLS for quotations, invoices and VAT lines, plus database-level
-- locks so issued documents can't be edited or deleted (INV-006, integrity rules 9 and 12).
-- Needs human review.

-- The quotation → invoice link is tenant-consistent like every other reference.
ALTER TABLE quotations ADD CONSTRAINT quotations_converted_invoice_fk
  FOREIGN KEY (tenant_id, converted_invoice_id) REFERENCES invoices (tenant_id, id);
--> statement-breakpoint

GRANT SELECT, INSERT, UPDATE, DELETE ON quotations, quotation_items, invoices, invoice_items
  TO invoiceflow_app;
--> statement-breakpoint
-- VAT lines are append-only: reversals are new rows.
GRANT SELECT, INSERT ON tax_transaction_lines TO invoiceflow_app;
--> statement-breakpoint

ALTER TABLE quotations ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY tenant_isolation ON quotations FOR ALL TO invoiceflow_app
  USING (tenant_id = app.tenant_id()) WITH CHECK (tenant_id = app.tenant_id());
--> statement-breakpoint
ALTER TABLE quotation_items ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY tenant_isolation ON quotation_items FOR ALL TO invoiceflow_app
  USING (tenant_id = app.tenant_id()) WITH CHECK (tenant_id = app.tenant_id());
--> statement-breakpoint
ALTER TABLE invoices ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY tenant_isolation ON invoices FOR ALL TO invoiceflow_app
  USING (tenant_id = app.tenant_id()) WITH CHECK (tenant_id = app.tenant_id());
--> statement-breakpoint
ALTER TABLE invoice_items ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY tenant_isolation ON invoice_items FOR ALL TO invoiceflow_app
  USING (tenant_id = app.tenant_id()) WITH CHECK (tenant_id = app.tenant_id());
--> statement-breakpoint
ALTER TABLE tax_transaction_lines ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY tenant_isolation ON tax_transaction_lines FOR ALL TO invoiceflow_app
  USING (tenant_id = app.tenant_id()) WITH CHECK (tenant_id = app.tenant_id());
--> statement-breakpoint

-- Invoices: once out of draft, only settlement and cancellation columns may change; the
-- totals must match the lines at the moment of issue; non-drafts can't be deleted.
CREATE OR REPLACE FUNCTION app.guard_invoice() RETURNS trigger
  LANGUAGE plpgsql AS $$
DECLARE
  mutable text[] := ARRAY['status', 'amount_paid', 'amount_credited', 'balance_due',
                          'cancelled_at', 'cancelled_by', 'cancel_reason', 'updated_at', 'version'];
  line_totals record;
BEGIN
  IF TG_OP = 'DELETE' THEN
    IF OLD.status <> 'draft' THEN
      RAISE EXCEPTION 'An issued invoice cannot be deleted' USING ERRCODE = '55000';
    END IF;
    RETURN OLD;
  END IF;

  IF OLD.status <> 'draft'
     AND (to_jsonb(NEW) - mutable) IS DISTINCT FROM (to_jsonb(OLD) - mutable) THEN
    RAISE EXCEPTION 'An issued invoice cannot be changed' USING ERRCODE = '55000';
  END IF;

  IF OLD.status = 'draft' AND NEW.status <> 'draft' THEN
    SELECT count(*) AS n,
           coalesce(sum(line_total), 0) AS total,
           coalesce(sum(tax_amount), 0) AS tax
      INTO line_totals
      FROM public.invoice_items WHERE invoice_id = NEW.id;
    IF line_totals.n = 0 OR line_totals.total <> NEW.total_amount
       OR line_totals.tax <> NEW.tax_amount THEN
      RAISE EXCEPTION 'Invoice totals do not match its lines' USING ERRCODE = '23514',
        CONSTRAINT = 'invoices_lines_reconcile';
    END IF;
  END IF;
  RETURN NEW;
END
$$;
--> statement-breakpoint
CREATE TRIGGER invoices_guard BEFORE UPDATE OR DELETE ON invoices
  FOR EACH ROW EXECUTE FUNCTION app.guard_invoice();
--> statement-breakpoint

-- Quotations: lines and amounts are fixed once sent; only the lifecycle columns move.
CREATE OR REPLACE FUNCTION app.guard_quotation() RETURNS trigger
  LANGUAGE plpgsql AS $$
DECLARE
  mutable text[] := ARRAY['status', 'converted_invoice_id', 'updated_at', 'version'];
BEGIN
  IF TG_OP = 'DELETE' THEN
    IF OLD.status <> 'draft' THEN
      RAISE EXCEPTION 'A sent quotation cannot be deleted' USING ERRCODE = '55000';
    END IF;
    RETURN OLD;
  END IF;
  IF OLD.status <> 'draft'
     AND (to_jsonb(NEW) - mutable) IS DISTINCT FROM (to_jsonb(OLD) - mutable) THEN
    RAISE EXCEPTION 'A sent quotation cannot be changed' USING ERRCODE = '55000';
  END IF;
  RETURN NEW;
END
$$;
--> statement-breakpoint
CREATE TRIGGER quotations_guard BEFORE UPDATE OR DELETE ON quotations
  FOR EACH ROW EXECUTE FUNCTION app.guard_quotation();
--> statement-breakpoint

-- Lines can only change while their document is a draft.
CREATE OR REPLACE FUNCTION app.guard_document_lines() RETURNS trigger
  LANGUAGE plpgsql AS $$
DECLARE
  parent_status text;
  row_data record;
BEGIN
  row_data := CASE WHEN TG_OP = 'DELETE' THEN OLD ELSE NEW END;
  IF TG_TABLE_NAME = 'invoice_items' THEN
    SELECT status INTO parent_status FROM public.invoices WHERE id = row_data.invoice_id;
  ELSE
    SELECT status INTO parent_status FROM public.quotations WHERE id = row_data.quotation_id;
  END IF;
  -- A missing parent means it is being deleted (cascade from a draft): allow.
  IF parent_status IS NOT NULL AND parent_status <> 'draft' THEN
    RAISE EXCEPTION 'Lines of a % document cannot be changed', parent_status
      USING ERRCODE = '55000';
  END IF;
  RETURN row_data;
END
$$;
--> statement-breakpoint
CREATE TRIGGER invoice_items_guard BEFORE INSERT OR UPDATE OR DELETE ON invoice_items
  FOR EACH ROW EXECUTE FUNCTION app.guard_document_lines();
--> statement-breakpoint
CREATE TRIGGER quotation_items_guard BEFORE INSERT OR UPDATE OR DELETE ON quotation_items
  FOR EACH ROW EXECUTE FUNCTION app.guard_document_lines();
--> statement-breakpoint

GRANT EXECUTE ON FUNCTION app.guard_invoice(), app.guard_quotation(), app.guard_document_lines()
  TO invoiceflow_app;
--> statement-breakpoint

CREATE TRIGGER quotations_touch_updated_at BEFORE UPDATE ON quotations
  FOR EACH ROW EXECUTE FUNCTION app.touch_updated_at();
--> statement-breakpoint
CREATE TRIGGER invoices_touch_updated_at BEFORE UPDATE ON invoices
  FOR EACH ROW EXECUTE FUNCTION app.touch_updated_at();
