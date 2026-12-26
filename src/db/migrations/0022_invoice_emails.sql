-- Emailing invoices, reminders and payment confirmations (issue #45, B170-B178).
-- Only new tables: nothing that exists changes.

CREATE TABLE "invoice_emails" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"administration_id" uuid NOT NULL,
	"sales_invoice_id" uuid NOT NULL,
	"sequence_no" integer NOT NULL,
	"kind" text NOT NULL,
	"language" text NOT NULL,
	"recipient" text NOT NULL,
	"subject" text NOT NULL,
	"body" text NOT NULL,
	"document_id" uuid,
	"open_cents" bigint NOT NULL,
	"status" text DEFAULT 'sending' NOT NULL,
	"failure" text,
	"created_by_user_id" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"finished_at" timestamp with time zone,
	CONSTRAINT "invoice_emails_administration_id_id_key" UNIQUE("administration_id","id"),
	CONSTRAINT "invoice_emails_sequence_key" UNIQUE("administration_id","sales_invoice_id","sequence_no"),
	CONSTRAINT "invoice_emails_sequence_check" CHECK ("invoice_emails"."sequence_no" >= 1),
	CONSTRAINT "invoice_emails_kind_check" CHECK ("invoice_emails"."kind" in ('invoice', 'credit_note', 'reminder_first', 'reminder_second', 'reminder_final', 'payment_confirmation')),
	CONSTRAINT "invoice_emails_language_check" CHECK ("invoice_emails"."language" ~ '^[a-z]{2}$'),
	CONSTRAINT "invoice_emails_recipient_check" CHECK (length("invoice_emails"."recipient") between 3 and 254 and "invoice_emails"."recipient" !~ '[[:space:][:cntrl:],;<>]'),
	CONSTRAINT "invoice_emails_subject_check" CHECK (length(btrim("invoice_emails"."subject")) between 1 and 200 and "invoice_emails"."subject" !~ '[[:cntrl:]]'),
	CONSTRAINT "invoice_emails_body_check" CHECK (length(btrim("invoice_emails"."body")) between 1 and 5000),
	CONSTRAINT "invoice_emails_status_check" CHECK ("invoice_emails"."status" in ('sending', 'sent', 'failed', 'unknown')),
	CONSTRAINT "invoice_emails_failure_check" CHECK ("invoice_emails"."failure" is null or "invoice_emails"."failure" in ('connection', 'tls', 'login', 'sender', 'recipient', 'message', 'program', 'interrupted')),
	CONSTRAINT "invoice_emails_status_fields_check" CHECK (("invoice_emails"."status" = 'sending') = ("invoice_emails"."finished_at" is null) and ("invoice_emails"."status" in ('failed', 'unknown')) = ("invoice_emails"."failure" is not null))
);
--> statement-breakpoint
CREATE TABLE "email_texts" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"administration_id" uuid NOT NULL,
	"kind" text NOT NULL,
	"language" text NOT NULL,
	"subject" text NOT NULL,
	"body" text NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "email_texts_administration_id_id_key" UNIQUE("administration_id","id"),
	CONSTRAINT "email_texts_kind_language_key" UNIQUE("administration_id","kind","language"),
	CONSTRAINT "email_texts_kind_check" CHECK ("email_texts"."kind" in ('invoice', 'credit_note', 'reminder_first', 'reminder_second', 'reminder_final', 'payment_confirmation')),
	CONSTRAINT "email_texts_language_check" CHECK ("email_texts"."language" ~ '^[a-z]{2}$'),
	CONSTRAINT "email_texts_subject_check" CHECK (length(btrim("email_texts"."subject")) between 1 and 200 and "email_texts"."subject" !~ '[[:cntrl:]]'),
	CONSTRAINT "email_texts_body_check" CHECK (length(btrim("email_texts"."body")) between 1 and 5000)
);
--> statement-breakpoint
ALTER TABLE "invoice_emails" ADD CONSTRAINT "invoice_emails_administration_id_administrations_id_fk" FOREIGN KEY ("administration_id") REFERENCES "public"."administrations"("id") ON DELETE no action ON UPDATE no action;
ALTER TABLE "invoice_emails" ADD CONSTRAINT "invoice_emails_sales_invoice_fk" FOREIGN KEY ("administration_id","sales_invoice_id") REFERENCES "public"."sales_invoices"("administration_id","id") ON DELETE no action ON UPDATE no action;
ALTER TABLE "invoice_emails" ADD CONSTRAINT "invoice_emails_document_fk" FOREIGN KEY ("administration_id","document_id") REFERENCES "public"."documents"("administration_id","id") ON DELETE no action ON UPDATE no action;
ALTER TABLE "email_texts" ADD CONSTRAINT "email_texts_administration_id_administrations_id_fk" FOREIGN KEY ("administration_id") REFERENCES "public"."administrations"("id") ON DELETE no action ON UPDATE no action;
-- One at a time per invoice: whatever the app does, the second of two clicks finds the first.
CREATE UNIQUE INDEX "invoice_emails_one_sending" ON "invoice_emails" USING btree ("administration_id","sales_invoice_id") WHERE "invoice_emails"."status" = 'sending';
--> statement-breakpoint

ALTER TABLE invoice_emails ENABLE ROW LEVEL SECURITY;
ALTER TABLE invoice_emails FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON invoice_emails FOR ALL TO frugalbird_app
  USING (administration_id = app.current_administration_id())
  WITH CHECK (administration_id = app.current_administration_id());
GRANT SELECT, INSERT, UPDATE ON invoice_emails TO frugalbird_app;
ALTER TABLE email_texts ENABLE ROW LEVEL SECURITY;
ALTER TABLE email_texts FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON email_texts FOR ALL TO frugalbird_app
  USING (administration_id = app.current_administration_id())
  WITH CHECK (administration_id = app.current_administration_id());
GRANT SELECT, INSERT, UPDATE, DELETE ON email_texts TO frugalbird_app;
--> statement-breakpoint

-- ===== History of what was sent: starts as "sending", gets one result and never changes after that =====
CREATE FUNCTION app.check_invoice_email_change() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  v_invoice sales_invoices%ROWTYPE;
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'An invoice email cannot be deleted' USING ERRCODE = 'restrict_violation';
  END IF;
  IF TG_OP = 'UPDATE' THEN
    IF OLD.status <> 'sending' OR NEW.status = 'sending' THEN
      RAISE EXCEPTION 'The result of an invoice email is fixed' USING ERRCODE = 'check_violation';
    END IF;
    IF to_jsonb(NEW) - 'status' - 'failure' - 'finished_at' IS DISTINCT FROM to_jsonb(OLD) - 'status' - 'failure' - 'finished_at' THEN
      RAISE EXCEPTION 'An invoice email cannot be changed' USING ERRCODE = 'check_violation';
    END IF;
    RETURN NEW;
  END IF;
  IF NEW.status <> 'sending' THEN
    RAISE EXCEPTION 'An invoice email starts as sending' USING ERRCODE = 'check_violation';
  END IF;
  SELECT * INTO v_invoice FROM sales_invoices i WHERE i.administration_id = NEW.administration_id AND i.id = NEW.sales_invoice_id;
  IF v_invoice.status IS DISTINCT FROM 'final' OR (v_invoice.kind = 'credit_note') <> (NEW.kind = 'credit_note') THEN
    RAISE EXCEPTION 'An invoice email needs a final document of its kind' USING ERRCODE = 'check_violation';
  END IF;
  -- The stored PDF goes along, except with a payment confirmation and for an imported invoice, which has none.
  IF (NEW.document_id IS NULL) <> (NEW.kind = 'payment_confirmation' OR v_invoice.is_imported)
     OR (NEW.document_id IS NOT NULL AND NOT EXISTS (
          SELECT 1 FROM documents d WHERE d.administration_id = NEW.administration_id AND d.id = NEW.document_id
             AND d.kind = 'sales_pdf' AND d.sales_invoice_id = NEW.sales_invoice_id)) THEN
    RAISE EXCEPTION 'The attachment of an invoice email is the PDF of its invoice' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;
--> statement-breakpoint
CREATE TRIGGER invoice_emails_change BEFORE INSERT OR UPDATE OR DELETE ON invoice_emails
  FOR EACH ROW EXECUTE FUNCTION app.check_invoice_email_change();
