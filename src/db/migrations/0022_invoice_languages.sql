-- Issue 40 (docs/beslissingen.md, B156): the language of an invoice, and the date notation and footer per language.
-- New columns with a default and a new empty table: no contact, invoice or booking changes, and a final invoice keeps
-- its own snapshot. Which languages there are is in the code (src/core/languages.ts); the checks only see the form.

ALTER TABLE "contacts" ADD COLUMN "language" text DEFAULT 'nl' NOT NULL;
ALTER TABLE "contacts" ADD CONSTRAINT "contacts_language_check" CHECK ("language" ~ '^[a-z]{2,3}(-[A-Za-z0-9]{2,8})*$');
ALTER TABLE "sales_invoices" ADD COLUMN "language" text DEFAULT 'nl' NOT NULL;
ALTER TABLE "sales_invoices" ADD CONSTRAINT "sales_invoices_language_check" CHECK ("language" ~ '^[a-z]{2,3}(-[A-Za-z0-9]{2,8})*$');
--> statement-breakpoint
CREATE TABLE "invoice_language_settings" (
	"administration_id" uuid NOT NULL,
	"language" text NOT NULL,
	"date_notation" text NOT NULL,
	"footer" text,
	CONSTRAINT "invoice_language_settings_pkey" PRIMARY KEY("administration_id","language"),
	CONSTRAINT "invoice_language_settings_language_check" CHECK ("language" ~ '^[a-z]{2,3}(-[A-Za-z0-9]{2,8})*$'),
	CONSTRAINT "invoice_language_settings_date_notation_check" CHECK ("date_notation" in ('long', 'numeric', 'iso'))
);
--> statement-breakpoint
ALTER TABLE "invoice_language_settings" ADD CONSTRAINT "invoice_language_settings_administration_id_administrations_id_fk" FOREIGN KEY ("administration_id") REFERENCES "public"."administrations"("id") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE invoice_language_settings ENABLE ROW LEVEL SECURITY;
ALTER TABLE invoice_language_settings FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON invoice_language_settings FOR ALL TO frugalbird_app
  USING (administration_id = app.current_administration_id())
  WITH CHECK (administration_id = app.current_administration_id());
GRANT SELECT, INSERT, UPDATE ON invoice_language_settings TO frugalbird_app;
