CREATE TABLE "document_payment_splits" (
	"id" serial PRIMARY KEY NOT NULL,
	"user_id" integer NOT NULL,
	"document_id" integer NOT NULL,
	"mode" text NOT NULL,
	"deposit_to" text DEFAULT '' NOT NULL,
	"reference" text DEFAULT '' NOT NULL,
	"amount" numeric(14, 2) NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "company_settings" ADD COLUMN "payment_modes" jsonb DEFAULT '[]'::jsonb NOT NULL;--> statement-breakpoint
ALTER TABLE "company_settings" ADD COLUMN "payment_banks" jsonb DEFAULT '["Nic Bank","Citizen Bank","Global IME Bank","Nepal Bank"]'::jsonb NOT NULL;--> statement-breakpoint
ALTER TABLE "company_settings" ADD COLUMN "payment_wallets" jsonb DEFAULT '["eSewa","Khalti","Fonepay"]'::jsonb NOT NULL;--> statement-breakpoint
ALTER TABLE "document_payment_splits" ADD CONSTRAINT "document_payment_splits_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "document_payment_splits" ADD CONSTRAINT "document_payment_splits_document_id_documents_id_fk" FOREIGN KEY ("document_id") REFERENCES "public"."documents"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "document_payment_splits_user_document_idx" ON "document_payment_splits" USING btree ("user_id","document_id");