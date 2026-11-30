CREATE TABLE "invoice_items" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"tenant_id" uuid NOT NULL,
	"line_no" smallint NOT NULL,
	"item_id" uuid,
	"description" text NOT NULL,
	"quantity" numeric(19, 4) NOT NULL,
	"unit_price" numeric(19, 4) NOT NULL,
	"discount_amount" numeric(19, 4) DEFAULT '0' NOT NULL,
	"document_discount_share" numeric(19, 4) DEFAULT '0' NOT NULL,
	"tax_code_id" uuid NOT NULL,
	"tax_treatment" text NOT NULL,
	"tax_rate" numeric(7, 4) NOT NULL,
	"gross_amount" numeric(19, 4) NOT NULL,
	"taxable_amount" numeric(19, 4) NOT NULL,
	"tax_amount" numeric(19, 4) NOT NULL,
	"line_total" numeric(19, 4) NOT NULL,
	"invoice_id" uuid NOT NULL,
	CONSTRAINT "invoice_items_line_key" UNIQUE("invoice_id","line_no"),
	CONSTRAINT "invoice_items_quantity_chk" CHECK ("invoice_items"."quantity" > 0),
	CONSTRAINT "invoice_items_amounts_chk" CHECK ("invoice_items"."unit_price" >= 0 AND "invoice_items"."discount_amount" >= 0)
);
--> statement-breakpoint
CREATE TABLE "invoices" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"tenant_id" uuid NOT NULL,
	"customer_id" uuid NOT NULL,
	"invoice_number" text,
	"invoice_type" text DEFAULT 'standard' NOT NULL,
	"invoice_date" date NOT NULL,
	"due_date" date NOT NULL,
	"currency_code" text DEFAULT 'AED' NOT NULL,
	"prices_include_tax" boolean DEFAULT false NOT NULL,
	"document_discount" numeric(19, 4) DEFAULT '0' NOT NULL,
	"subtotal" numeric(19, 4) DEFAULT '0' NOT NULL,
	"discount_amount" numeric(19, 4) DEFAULT '0' NOT NULL,
	"taxable_total" numeric(19, 4) DEFAULT '0' NOT NULL,
	"tax_amount" numeric(19, 4) DEFAULT '0' NOT NULL,
	"total_amount" numeric(19, 4) DEFAULT '0' NOT NULL,
	"amount_paid" numeric(19, 4) DEFAULT '0' NOT NULL,
	"amount_credited" numeric(19, 4) DEFAULT '0' NOT NULL,
	"balance_due" numeric(19, 4) GENERATED ALWAYS AS (total_amount - amount_paid - amount_credited) STORED,
	"status" text DEFAULT 'draft' NOT NULL,
	"quotation_id" uuid,
	"customer_snapshot" jsonb,
	"seller_snapshot" jsonb,
	"is_tax_invoice" boolean DEFAULT false NOT NULL,
	"notes" text,
	"version" integer DEFAULT 1 NOT NULL,
	"created_by" uuid NOT NULL,
	"issued_at" timestamp with time zone,
	"issued_by" uuid,
	"cancelled_at" timestamp with time zone,
	"cancelled_by" uuid,
	"cancel_reason" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "invoices_tenant_id_id_key" UNIQUE("tenant_id","id"),
	CONSTRAINT "invoices_tenant_number_key" UNIQUE("tenant_id","invoice_number"),
	CONSTRAINT "invoices_tenant_quotation_key" UNIQUE("tenant_id","quotation_id"),
	CONSTRAINT "invoices_status_chk" CHECK ("invoices"."status" IN ('draft','issued','partially_paid','paid','cancelled')),
	CONSTRAINT "invoices_type_chk" CHECK ("invoices"."invoice_type" IN ('standard','opening_balance')),
	CONSTRAINT "invoices_due_chk" CHECK ("invoices"."due_date" >= "invoices"."invoice_date"),
	CONSTRAINT "invoices_number_chk" CHECK ("invoices"."status" = 'draft' OR "invoices"."invoice_number" IS NOT NULL),
	CONSTRAINT "invoices_settlement_chk" CHECK ("invoices"."amount_paid" >= 0 AND "invoices"."amount_credited" >= 0 AND "invoices"."amount_paid" + "invoices"."amount_credited" <= "invoices"."total_amount"),
	CONSTRAINT "invoices_cancel_chk" CHECK (("invoices"."status" = 'cancelled') = ("invoices"."cancelled_at" IS NOT NULL AND "invoices"."cancel_reason" IS NOT NULL))
);
--> statement-breakpoint
CREATE TABLE "quotation_items" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"tenant_id" uuid NOT NULL,
	"line_no" smallint NOT NULL,
	"item_id" uuid,
	"description" text NOT NULL,
	"quantity" numeric(19, 4) NOT NULL,
	"unit_price" numeric(19, 4) NOT NULL,
	"discount_amount" numeric(19, 4) DEFAULT '0' NOT NULL,
	"document_discount_share" numeric(19, 4) DEFAULT '0' NOT NULL,
	"tax_code_id" uuid NOT NULL,
	"tax_treatment" text NOT NULL,
	"tax_rate" numeric(7, 4) NOT NULL,
	"gross_amount" numeric(19, 4) NOT NULL,
	"taxable_amount" numeric(19, 4) NOT NULL,
	"tax_amount" numeric(19, 4) NOT NULL,
	"line_total" numeric(19, 4) NOT NULL,
	"quotation_id" uuid NOT NULL,
	CONSTRAINT "quotation_items_line_key" UNIQUE("quotation_id","line_no"),
	CONSTRAINT "quotation_items_quantity_chk" CHECK ("quotation_items"."quantity" > 0),
	CONSTRAINT "quotation_items_amounts_chk" CHECK ("quotation_items"."unit_price" >= 0 AND "quotation_items"."discount_amount" >= 0)
);
--> statement-breakpoint
CREATE TABLE "quotations" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"tenant_id" uuid NOT NULL,
	"customer_id" uuid NOT NULL,
	"quotation_number" text,
	"quotation_date" date NOT NULL,
	"expiry_date" date,
	"currency_code" text DEFAULT 'AED' NOT NULL,
	"prices_include_tax" boolean DEFAULT false NOT NULL,
	"document_discount" numeric(19, 4) DEFAULT '0' NOT NULL,
	"subtotal" numeric(19, 4) DEFAULT '0' NOT NULL,
	"discount_amount" numeric(19, 4) DEFAULT '0' NOT NULL,
	"taxable_total" numeric(19, 4) DEFAULT '0' NOT NULL,
	"tax_amount" numeric(19, 4) DEFAULT '0' NOT NULL,
	"total_amount" numeric(19, 4) DEFAULT '0' NOT NULL,
	"terms" text,
	"notes" text,
	"status" text DEFAULT 'draft' NOT NULL,
	"converted_invoice_id" uuid,
	"sent_at" timestamp with time zone,
	"version" integer DEFAULT 1 NOT NULL,
	"created_by" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "quotations_tenant_id_id_key" UNIQUE("tenant_id","id"),
	CONSTRAINT "quotations_tenant_number_key" UNIQUE("tenant_id","quotation_number"),
	CONSTRAINT "quotations_tenant_converted_invoice_key" UNIQUE("tenant_id","converted_invoice_id"),
	CONSTRAINT "quotations_status_chk" CHECK ("quotations"."status" IN ('draft','sent','accepted','rejected','expired','converted')),
	CONSTRAINT "quotations_converted_chk" CHECK (("quotations"."status" = 'converted') = ("quotations"."converted_invoice_id" IS NOT NULL)),
	CONSTRAINT "quotations_number_chk" CHECK ("quotations"."status" = 'draft' OR "quotations"."quotation_number" IS NOT NULL),
	CONSTRAINT "quotations_expiry_chk" CHECK ("quotations"."expiry_date" IS NULL OR "quotations"."expiry_date" >= "quotations"."quotation_date")
);
--> statement-breakpoint
CREATE TABLE "tax_transaction_lines" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"tenant_id" uuid NOT NULL,
	"source_type" text NOT NULL,
	"source_id" uuid NOT NULL,
	"source_line_id" uuid,
	"transaction_date" date NOT NULL,
	"direction" text NOT NULL,
	"tax_code_id" uuid NOT NULL,
	"tax_treatment" text NOT NULL,
	"taxable_amount" numeric(19, 4) NOT NULL,
	"tax_rate" numeric(7, 4) NOT NULL,
	"tax_amount" numeric(19, 4) NOT NULL,
	"recoverable_amount" numeric(19, 4) DEFAULT '0' NOT NULL,
	"is_reversal" boolean DEFAULT false NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "tax_lines_source_chk" CHECK ("tax_transaction_lines"."source_type" IN ('invoice','credit_note','purchase_bill','expense')),
	CONSTRAINT "tax_lines_direction_chk" CHECK ("tax_transaction_lines"."direction" IN ('output','input'))
);
--> statement-breakpoint
ALTER TABLE "invoice_items" ADD CONSTRAINT "invoice_items_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "invoice_items" ADD CONSTRAINT "invoice_items_tax_code_id_tax_codes_id_fk" FOREIGN KEY ("tax_code_id") REFERENCES "public"."tax_codes"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "invoice_items" ADD CONSTRAINT "invoice_items_invoice_fk" FOREIGN KEY ("tenant_id","invoice_id") REFERENCES "public"."invoices"("tenant_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "invoice_items" ADD CONSTRAINT "invoice_items_item_fk" FOREIGN KEY ("tenant_id","item_id") REFERENCES "public"."items"("tenant_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "invoices" ADD CONSTRAINT "invoices_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "invoices" ADD CONSTRAINT "invoices_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "invoices" ADD CONSTRAINT "invoices_issued_by_users_id_fk" FOREIGN KEY ("issued_by") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "invoices" ADD CONSTRAINT "invoices_cancelled_by_users_id_fk" FOREIGN KEY ("cancelled_by") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "invoices" ADD CONSTRAINT "invoices_customer_fk" FOREIGN KEY ("tenant_id","customer_id") REFERENCES "public"."customers"("tenant_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "invoices" ADD CONSTRAINT "invoices_quotation_fk" FOREIGN KEY ("tenant_id","quotation_id") REFERENCES "public"."quotations"("tenant_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "quotation_items" ADD CONSTRAINT "quotation_items_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "quotation_items" ADD CONSTRAINT "quotation_items_tax_code_id_tax_codes_id_fk" FOREIGN KEY ("tax_code_id") REFERENCES "public"."tax_codes"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "quotation_items" ADD CONSTRAINT "quotation_items_quotation_fk" FOREIGN KEY ("tenant_id","quotation_id") REFERENCES "public"."quotations"("tenant_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "quotation_items" ADD CONSTRAINT "quotation_items_item_fk" FOREIGN KEY ("tenant_id","item_id") REFERENCES "public"."items"("tenant_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "quotations" ADD CONSTRAINT "quotations_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "quotations" ADD CONSTRAINT "quotations_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "quotations" ADD CONSTRAINT "quotations_customer_fk" FOREIGN KEY ("tenant_id","customer_id") REFERENCES "public"."customers"("tenant_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "tax_transaction_lines" ADD CONSTRAINT "tax_transaction_lines_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "tax_transaction_lines" ADD CONSTRAINT "tax_transaction_lines_tax_code_id_tax_codes_id_fk" FOREIGN KEY ("tax_code_id") REFERENCES "public"."tax_codes"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "invoices_tenant_customer_idx" ON "invoices" USING btree ("tenant_id","customer_id","status");--> statement-breakpoint
CREATE INDEX "invoices_tenant_date_idx" ON "invoices" USING btree ("tenant_id","invoice_date");--> statement-breakpoint
CREATE INDEX "invoices_tenant_due_idx" ON "invoices" USING btree ("tenant_id","due_date");--> statement-breakpoint
CREATE INDEX "quotations_tenant_customer_idx" ON "quotations" USING btree ("tenant_id","customer_id","status");--> statement-breakpoint
CREATE INDEX "quotations_tenant_date_idx" ON "quotations" USING btree ("tenant_id","quotation_date");--> statement-breakpoint
CREATE INDEX "tax_lines_tenant_date_idx" ON "tax_transaction_lines" USING btree ("tenant_id","transaction_date","direction");--> statement-breakpoint
CREATE INDEX "tax_lines_source_idx" ON "tax_transaction_lines" USING btree ("tenant_id","source_type","source_id");