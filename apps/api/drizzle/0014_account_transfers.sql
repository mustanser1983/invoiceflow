CREATE TABLE "account_transfers" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"tenant_id" uuid NOT NULL,
	"transfer_number" text NOT NULL,
	"transfer_date" date NOT NULL,
	"source_account_id" uuid NOT NULL,
	"destination_account_id" uuid NOT NULL,
	"amount" numeric(19, 4) NOT NULL,
	"reference" text,
	"description" text,
	"status" text DEFAULT 'posted' NOT NULL,
	"voided_at" timestamp with time zone,
	"voided_by" uuid,
	"void_reason" text,
	"created_by" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "account_transfers_tenant_id_id_key" UNIQUE("tenant_id","id"),
	CONSTRAINT "account_transfers_tenant_number_key" UNIQUE("tenant_id","transfer_number"),
	CONSTRAINT "account_transfers_amount_chk" CHECK ("account_transfers"."amount" > 0),
	CONSTRAINT "account_transfers_accounts_chk" CHECK ("account_transfers"."source_account_id" <> "account_transfers"."destination_account_id"),
	CONSTRAINT "account_transfers_status_chk" CHECK ("account_transfers"."status" IN ('posted','void')),
	CONSTRAINT "account_transfers_void_chk" CHECK (("account_transfers"."status" = 'void') = ("account_transfers"."voided_at" IS NOT NULL AND "account_transfers"."void_reason" IS NOT NULL))
);
--> statement-breakpoint
ALTER TABLE "account_transfers" ADD CONSTRAINT "account_transfers_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "account_transfers" ADD CONSTRAINT "account_transfers_voided_by_users_id_fk" FOREIGN KEY ("voided_by") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "account_transfers" ADD CONSTRAINT "account_transfers_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "account_transfers" ADD CONSTRAINT "account_transfers_source_fk" FOREIGN KEY ("tenant_id","source_account_id") REFERENCES "public"."bank_accounts"("tenant_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "account_transfers" ADD CONSTRAINT "account_transfers_destination_fk" FOREIGN KEY ("tenant_id","destination_account_id") REFERENCES "public"."bank_accounts"("tenant_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "account_transfers_tenant_date_idx" ON "account_transfers" USING btree ("tenant_id","transfer_date");