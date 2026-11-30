CREATE TABLE "expenses" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"tenant_id" uuid NOT NULL,
	"expense_number" text,
	"expense_date" date NOT NULL,
	"category_id" uuid NOT NULL,
	"supplier_id" uuid,
	"description" text NOT NULL,
	"entered_amount" numeric(19, 4) NOT NULL,
	"amount_includes_tax" boolean DEFAULT true NOT NULL,
	"amount" numeric(19, 4) NOT NULL,
	"tax_code_id" uuid NOT NULL,
	"tax_treatment" text NOT NULL,
	"tax_rate" numeric(7, 4) NOT NULL,
	"tax_amount" numeric(19, 4) DEFAULT '0' NOT NULL,
	"is_recoverable" boolean DEFAULT true NOT NULL,
	"recoverable_tax" numeric(19, 4) DEFAULT '0' NOT NULL,
	"total_amount" numeric(19, 4) NOT NULL,
	"payment_method" text NOT NULL,
	"bank_account_id" uuid NOT NULL,
	"reference" text,
	"status" text DEFAULT 'draft' NOT NULL,
	"version" integer DEFAULT 1 NOT NULL,
	"created_by" uuid NOT NULL,
	"posted_at" timestamp with time zone,
	"posted_by" uuid,
	"voided_at" timestamp with time zone,
	"voided_by" uuid,
	"void_reason" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "expenses_tenant_id_id_key" UNIQUE("tenant_id","id"),
	CONSTRAINT "expenses_tenant_number_key" UNIQUE("tenant_id","expense_number"),
	CONSTRAINT "expenses_status_chk" CHECK ("expenses"."status" IN ('draft','posted','void')),
	CONSTRAINT "expenses_method_chk" CHECK ("expenses"."payment_method" IN ('cash','bank_transfer','card','cheque','other')),
	CONSTRAINT "expenses_amount_chk" CHECK ("expenses"."entered_amount" > 0 AND "expenses"."amount" >= 0),
	CONSTRAINT "expenses_total_chk" CHECK ("expenses"."total_amount" = "expenses"."amount" + "expenses"."tax_amount"),
	CONSTRAINT "expenses_number_chk" CHECK ("expenses"."status" = 'draft' OR "expenses"."expense_number" IS NOT NULL),
	CONSTRAINT "expenses_void_chk" CHECK (("expenses"."status" = 'void') = ("expenses"."voided_at" IS NOT NULL AND "expenses"."void_reason" IS NOT NULL))
);
--> statement-breakpoint
CREATE TABLE "purchase_bills" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"tenant_id" uuid NOT NULL,
	"supplier_id" uuid NOT NULL,
	"supplier_invoice_number" text,
	"internal_reference" text,
	"bill_type" text DEFAULT 'standard' NOT NULL,
	"bill_date" date NOT NULL,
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
	"balance_due" numeric(19, 4) GENERATED ALWAYS AS (total_amount - amount_paid) STORED,
	"recoverable_tax" numeric(19, 4) DEFAULT '0' NOT NULL,
	"status" text DEFAULT 'draft' NOT NULL,
	"supplier_snapshot" jsonb,
	"notes" text,
	"version" integer DEFAULT 1 NOT NULL,
	"created_by" uuid NOT NULL,
	"posted_at" timestamp with time zone,
	"posted_by" uuid,
	"voided_at" timestamp with time zone,
	"voided_by" uuid,
	"void_reason" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "purchase_bills_tenant_id_id_key" UNIQUE("tenant_id","id"),
	CONSTRAINT "purchase_bills_tenant_reference_key" UNIQUE("tenant_id","internal_reference"),
	CONSTRAINT "purchase_bills_status_chk" CHECK ("purchase_bills"."status" IN ('draft','posted','partially_paid','paid','void')),
	CONSTRAINT "purchase_bills_type_chk" CHECK ("purchase_bills"."bill_type" IN ('standard','opening_balance')),
	CONSTRAINT "purchase_bills_due_chk" CHECK ("purchase_bills"."due_date" >= "purchase_bills"."bill_date"),
	CONSTRAINT "purchase_bills_reference_chk" CHECK ("purchase_bills"."status" = 'draft' OR "purchase_bills"."internal_reference" IS NOT NULL),
	CONSTRAINT "purchase_bills_paid_chk" CHECK ("purchase_bills"."amount_paid" >= 0 AND "purchase_bills"."amount_paid" <= "purchase_bills"."total_amount"),
	CONSTRAINT "purchase_bills_void_chk" CHECK (("purchase_bills"."status" = 'void') = ("purchase_bills"."voided_at" IS NOT NULL AND "purchase_bills"."void_reason" IS NOT NULL))
);
--> statement-breakpoint
CREATE TABLE "purchase_items" (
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
	"purchase_bill_id" uuid NOT NULL,
	"expense_category_id" uuid,
	"is_recoverable" boolean DEFAULT true NOT NULL,
	"self_assessed_tax" numeric(19, 4) DEFAULT '0' NOT NULL,
	CONSTRAINT "purchase_items_line_key" UNIQUE("purchase_bill_id","line_no"),
	CONSTRAINT "purchase_items_quantity_chk" CHECK ("purchase_items"."quantity" > 0),
	CONSTRAINT "purchase_items_amounts_chk" CHECK ("purchase_items"."unit_price" >= 0 AND "purchase_items"."discount_amount" >= 0)
);
--> statement-breakpoint
CREATE TABLE "supplier_payment_allocations" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"tenant_id" uuid NOT NULL,
	"supplier_payment_id" uuid NOT NULL,
	"purchase_bill_id" uuid NOT NULL,
	"allocated_amount" numeric(19, 4) NOT NULL,
	"allocation_date" date NOT NULL,
	"reversed_at" timestamp with time zone,
	"created_by" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "supplier_payment_allocations_amount_chk" CHECK ("supplier_payment_allocations"."allocated_amount" > 0)
);
--> statement-breakpoint
CREATE TABLE "supplier_payments" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"tenant_id" uuid NOT NULL,
	"supplier_id" uuid NOT NULL,
	"payment_number" text NOT NULL,
	"payment_date" date NOT NULL,
	"payment_method" text NOT NULL,
	"bank_account_id" uuid NOT NULL,
	"amount" numeric(19, 4) NOT NULL,
	"allocated_amount" numeric(19, 4) DEFAULT '0' NOT NULL,
	"unallocated_amount" numeric(19, 4) GENERATED ALWAYS AS (amount - allocated_amount) STORED,
	"reference" text,
	"notes" text,
	"status" text DEFAULT 'posted' NOT NULL,
	"voided_at" timestamp with time zone,
	"voided_by" uuid,
	"void_reason" text,
	"created_by" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "supplier_payments_tenant_id_id_key" UNIQUE("tenant_id","id"),
	CONSTRAINT "supplier_payments_tenant_number_key" UNIQUE("tenant_id","payment_number"),
	CONSTRAINT "supplier_payments_method_chk" CHECK ("supplier_payments"."payment_method" IN ('cash','bank_transfer','card','cheque','other')),
	CONSTRAINT "supplier_payments_status_chk" CHECK ("supplier_payments"."status" IN ('posted','void')),
	CONSTRAINT "supplier_payments_amount_chk" CHECK ("supplier_payments"."amount" > 0),
	CONSTRAINT "supplier_payments_allocated_chk" CHECK ("supplier_payments"."allocated_amount" >= 0 AND "supplier_payments"."allocated_amount" <= "supplier_payments"."amount"),
	CONSTRAINT "supplier_payments_void_chk" CHECK (("supplier_payments"."status" = 'void') = ("supplier_payments"."voided_at" IS NOT NULL AND "supplier_payments"."void_reason" IS NOT NULL))
);
--> statement-breakpoint
ALTER TABLE "expenses" ADD CONSTRAINT "expenses_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "expenses" ADD CONSTRAINT "expenses_tax_code_id_tax_codes_id_fk" FOREIGN KEY ("tax_code_id") REFERENCES "public"."tax_codes"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "expenses" ADD CONSTRAINT "expenses_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "expenses" ADD CONSTRAINT "expenses_posted_by_users_id_fk" FOREIGN KEY ("posted_by") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "expenses" ADD CONSTRAINT "expenses_voided_by_users_id_fk" FOREIGN KEY ("voided_by") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "expenses" ADD CONSTRAINT "expenses_category_fk" FOREIGN KEY ("tenant_id","category_id") REFERENCES "public"."expense_categories"("tenant_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "expenses" ADD CONSTRAINT "expenses_supplier_fk" FOREIGN KEY ("tenant_id","supplier_id") REFERENCES "public"."suppliers"("tenant_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "expenses" ADD CONSTRAINT "expenses_account_fk" FOREIGN KEY ("tenant_id","bank_account_id") REFERENCES "public"."bank_accounts"("tenant_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "purchase_bills" ADD CONSTRAINT "purchase_bills_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "purchase_bills" ADD CONSTRAINT "purchase_bills_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "purchase_bills" ADD CONSTRAINT "purchase_bills_posted_by_users_id_fk" FOREIGN KEY ("posted_by") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "purchase_bills" ADD CONSTRAINT "purchase_bills_voided_by_users_id_fk" FOREIGN KEY ("voided_by") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "purchase_bills" ADD CONSTRAINT "purchase_bills_supplier_fk" FOREIGN KEY ("tenant_id","supplier_id") REFERENCES "public"."suppliers"("tenant_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "purchase_items" ADD CONSTRAINT "purchase_items_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "purchase_items" ADD CONSTRAINT "purchase_items_tax_code_id_tax_codes_id_fk" FOREIGN KEY ("tax_code_id") REFERENCES "public"."tax_codes"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "purchase_items" ADD CONSTRAINT "purchase_items_bill_fk" FOREIGN KEY ("tenant_id","purchase_bill_id") REFERENCES "public"."purchase_bills"("tenant_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "purchase_items" ADD CONSTRAINT "purchase_items_category_fk" FOREIGN KEY ("tenant_id","expense_category_id") REFERENCES "public"."expense_categories"("tenant_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "supplier_payment_allocations" ADD CONSTRAINT "supplier_payment_allocations_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "supplier_payment_allocations" ADD CONSTRAINT "supplier_payment_allocations_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "supplier_payment_allocations" ADD CONSTRAINT "supplier_payment_allocations_payment_fk" FOREIGN KEY ("tenant_id","supplier_payment_id") REFERENCES "public"."supplier_payments"("tenant_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "supplier_payment_allocations" ADD CONSTRAINT "supplier_payment_allocations_bill_fk" FOREIGN KEY ("tenant_id","purchase_bill_id") REFERENCES "public"."purchase_bills"("tenant_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "supplier_payments" ADD CONSTRAINT "supplier_payments_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "supplier_payments" ADD CONSTRAINT "supplier_payments_voided_by_users_id_fk" FOREIGN KEY ("voided_by") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "supplier_payments" ADD CONSTRAINT "supplier_payments_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "supplier_payments" ADD CONSTRAINT "supplier_payments_supplier_fk" FOREIGN KEY ("tenant_id","supplier_id") REFERENCES "public"."suppliers"("tenant_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "supplier_payments" ADD CONSTRAINT "supplier_payments_account_fk" FOREIGN KEY ("tenant_id","bank_account_id") REFERENCES "public"."bank_accounts"("tenant_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "expenses_tenant_date_idx" ON "expenses" USING btree ("tenant_id","expense_date");--> statement-breakpoint
CREATE INDEX "expenses_tenant_category_idx" ON "expenses" USING btree ("tenant_id","category_id");--> statement-breakpoint
CREATE INDEX "purchase_bills_tenant_supplier_idx" ON "purchase_bills" USING btree ("tenant_id","supplier_id","status");--> statement-breakpoint
CREATE INDEX "purchase_bills_tenant_date_idx" ON "purchase_bills" USING btree ("tenant_id","bill_date");--> statement-breakpoint
CREATE INDEX "supplier_payment_allocations_payment_idx" ON "supplier_payment_allocations" USING btree ("supplier_payment_id");--> statement-breakpoint
CREATE INDEX "supplier_payment_allocations_bill_idx" ON "supplier_payment_allocations" USING btree ("purchase_bill_id");--> statement-breakpoint
CREATE INDEX "supplier_payments_tenant_supplier_idx" ON "supplier_payments" USING btree ("tenant_id","supplier_id","payment_date");