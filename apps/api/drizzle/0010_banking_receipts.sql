CREATE TABLE "bank_accounts" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"tenant_id" uuid NOT NULL,
	"account_name" text NOT NULL,
	"account_type" text NOT NULL,
	"bank_name" text,
	"account_number_last4" text,
	"iban_last4" text,
	"currency_code" text DEFAULT 'AED' NOT NULL,
	"opening_balance" numeric(19, 4) DEFAULT '0' NOT NULL,
	"opening_balance_date" date NOT NULL,
	"status" text DEFAULT 'active' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "bank_accounts_tenant_id_id_key" UNIQUE("tenant_id","id"),
	CONSTRAINT "bank_accounts_tenant_name_key" UNIQUE("tenant_id","account_name"),
	CONSTRAINT "bank_accounts_type_chk" CHECK ("bank_accounts"."account_type" IN ('bank','cash')),
	CONSTRAINT "bank_accounts_status_chk" CHECK ("bank_accounts"."status" IN ('active','inactive')),
	CONSTRAINT "bank_accounts_currency_chk" CHECK ("bank_accounts"."currency_code" ~ '^[A-Z]{3}$'),
	CONSTRAINT "bank_accounts_last4_chk" CHECK (("bank_accounts"."account_number_last4" IS NULL OR "bank_accounts"."account_number_last4" ~ '^[0-9]{4}$') AND ("bank_accounts"."iban_last4" IS NULL OR "bank_accounts"."iban_last4" ~ '^[0-9A-Z]{4}$'))
);
--> statement-breakpoint
CREATE TABLE "bank_transactions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"tenant_id" uuid NOT NULL,
	"bank_account_id" uuid NOT NULL,
	"transaction_date" date NOT NULL,
	"transaction_type" text NOT NULL,
	"direction" smallint NOT NULL,
	"amount" numeric(19, 4) NOT NULL,
	"reference" text,
	"description" text,
	"source_type" text,
	"source_id" uuid,
	"reverses_id" uuid,
	"created_by" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "bank_transactions_type_chk" CHECK ("bank_transactions"."transaction_type" IN ('receipt','supplier_payment','expense','deposit','withdrawal','transfer_in','transfer_out','reversal')),
	CONSTRAINT "bank_transactions_direction_chk" CHECK ("bank_transactions"."direction" IN (1, -1)),
	CONSTRAINT "bank_transactions_amount_chk" CHECK ("bank_transactions"."amount" > 0),
	CONSTRAINT "bank_transactions_source_chk" CHECK (("bank_transactions"."source_type" IS NULL) = ("bank_transactions"."source_id" IS NULL))
);
--> statement-breakpoint
CREATE TABLE "receipt_allocations" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"tenant_id" uuid NOT NULL,
	"receipt_id" uuid NOT NULL,
	"invoice_id" uuid NOT NULL,
	"allocated_amount" numeric(19, 4) NOT NULL,
	"allocation_date" date NOT NULL,
	"reversed_at" timestamp with time zone,
	"created_by" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "receipt_allocations_amount_chk" CHECK ("receipt_allocations"."allocated_amount" > 0)
);
--> statement-breakpoint
CREATE TABLE "receipts" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"tenant_id" uuid NOT NULL,
	"customer_id" uuid NOT NULL,
	"receipt_number" text NOT NULL,
	"receipt_date" date NOT NULL,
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
	CONSTRAINT "receipts_tenant_id_id_key" UNIQUE("tenant_id","id"),
	CONSTRAINT "receipts_tenant_number_key" UNIQUE("tenant_id","receipt_number"),
	CONSTRAINT "receipts_method_chk" CHECK ("receipts"."payment_method" IN ('cash','bank_transfer','card','cheque','other')),
	CONSTRAINT "receipts_status_chk" CHECK ("receipts"."status" IN ('posted','void')),
	CONSTRAINT "receipts_amount_chk" CHECK ("receipts"."amount" > 0),
	CONSTRAINT "receipts_allocated_chk" CHECK ("receipts"."allocated_amount" >= 0 AND "receipts"."allocated_amount" <= "receipts"."amount"),
	CONSTRAINT "receipts_void_chk" CHECK (("receipts"."status" = 'void') = ("receipts"."voided_at" IS NOT NULL AND "receipts"."void_reason" IS NOT NULL))
);
--> statement-breakpoint
ALTER TABLE "bank_accounts" ADD CONSTRAINT "bank_accounts_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "bank_transactions" ADD CONSTRAINT "bank_transactions_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "bank_transactions" ADD CONSTRAINT "bank_transactions_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "bank_transactions" ADD CONSTRAINT "bank_transactions_account_fk" FOREIGN KEY ("tenant_id","bank_account_id") REFERENCES "public"."bank_accounts"("tenant_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "receipt_allocations" ADD CONSTRAINT "receipt_allocations_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "receipt_allocations" ADD CONSTRAINT "receipt_allocations_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "receipt_allocations" ADD CONSTRAINT "receipt_allocations_receipt_fk" FOREIGN KEY ("tenant_id","receipt_id") REFERENCES "public"."receipts"("tenant_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "receipt_allocations" ADD CONSTRAINT "receipt_allocations_invoice_fk" FOREIGN KEY ("tenant_id","invoice_id") REFERENCES "public"."invoices"("tenant_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "receipts" ADD CONSTRAINT "receipts_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "receipts" ADD CONSTRAINT "receipts_voided_by_users_id_fk" FOREIGN KEY ("voided_by") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "receipts" ADD CONSTRAINT "receipts_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "receipts" ADD CONSTRAINT "receipts_customer_fk" FOREIGN KEY ("tenant_id","customer_id") REFERENCES "public"."customers"("tenant_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "receipts" ADD CONSTRAINT "receipts_account_fk" FOREIGN KEY ("tenant_id","bank_account_id") REFERENCES "public"."bank_accounts"("tenant_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "bank_transactions_account_date_idx" ON "bank_transactions" USING btree ("tenant_id","bank_account_id","transaction_date");--> statement-breakpoint
CREATE INDEX "receipt_allocations_receipt_idx" ON "receipt_allocations" USING btree ("receipt_id");--> statement-breakpoint
CREATE INDEX "receipt_allocations_invoice_idx" ON "receipt_allocations" USING btree ("invoice_id");--> statement-breakpoint
CREATE INDEX "receipts_tenant_customer_idx" ON "receipts" USING btree ("tenant_id","customer_id","receipt_date");