-- Payment providers (issue #42, B180-B186): an account at a provider, such as a BTCPay Server store, works like a
-- bank account without an IBAN. Its transactions go through the bank flow; the connection holds the encrypted key.
-- Existing accounts, imports and transactions do not change.

ALTER TABLE bank_accounts ALTER COLUMN iban DROP NOT NULL;
--> statement-breakpoint
ALTER TABLE bank_accounts ADD COLUMN provider text;
--> statement-breakpoint
ALTER TABLE bank_accounts ADD CONSTRAINT bank_accounts_provider_check CHECK (provider IS NULL OR provider IN ('btcpay'));
--> statement-breakpoint
ALTER TABLE bank_accounts ADD CONSTRAINT bank_accounts_iban_or_provider_check CHECK ((iban IS NULL) = (provider IS NOT NULL));
--> statement-breakpoint
ALTER TABLE bank_imports DROP CONSTRAINT bank_imports_format_check;
--> statement-breakpoint
-- 'manual' is one transaction that a user added to an account at a provider.
ALTER TABLE bank_imports ADD CONSTRAINT bank_imports_format_check CHECK (format IN ('camt053', 'ing_csv', 'psd2', 'btcpay', 'manual'));
--> statement-breakpoint

CREATE TABLE "payment_connections" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"administration_id" uuid NOT NULL REFERENCES "administrations"("id"),
	"bank_account_id" uuid NOT NULL,
	-- The account at the provider: the id of the store at BTCPay Server.
	"external_account" text NOT NULL,
	"server_url" text NOT NULL,
	-- AES-256-GCM (src/lib/secrets.ts); NULL is disconnected.
	"secret_ciphertext" text,
	-- What was created at the provider before this moment cannot change any more; NULL fetches from the start.
	"fetch_from" timestamp with time zone,
	"last_fetched_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "payment_connections_administration_id_id_key" UNIQUE("administration_id","id"),
	CONSTRAINT "payment_connections_bank_account_key" UNIQUE("administration_id","bank_account_id"),
	-- The same store twice would count every payment twice.
	CONSTRAINT "payment_connections_external_account_key" UNIQUE("administration_id","external_account"),
	CONSTRAINT "payment_connections_bank_account_fk" FOREIGN KEY ("administration_id","bank_account_id") REFERENCES "bank_accounts"("administration_id","id"),
	CONSTRAINT "payment_connections_external_account_check" CHECK ("external_account" ~ '^[A-Za-z0-9_-]{1,100}$'),
	CONSTRAINT "payment_connections_server_url_check" CHECK ("server_url" ~ '^https://[^[:space:]@?#]+$' and length("server_url") <= 300),
	CONSTRAINT "payment_connections_secret_check" CHECK ("secret_ciphertext" ~ '^v1\.[A-Za-z0-9_.-]+$')
);
--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE ON payment_connections TO frugalbird_app;
--> statement-breakpoint
ALTER TABLE payment_connections ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE payment_connections FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY tenant_isolation ON payment_connections FOR ALL TO frugalbird_app
  USING (administration_id = app.current_administration_id())
  WITH CHECK (administration_id = app.current_administration_id());
--> statement-breakpoint

-- ===== An account stays what it is: at a bank, or at one provider; a connection stays with its store =====
CREATE FUNCTION app.check_bank_account_provider() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.provider IS DISTINCT FROM OLD.provider THEN
    RAISE EXCEPTION 'The provider of a bank account cannot change' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;
--> statement-breakpoint
CREATE TRIGGER bank_accounts_provider BEFORE UPDATE ON bank_accounts
  FOR EACH ROW EXECUTE FUNCTION app.check_bank_account_provider();
--> statement-breakpoint
CREATE FUNCTION app.check_payment_connection() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM bank_accounts b WHERE b.administration_id = NEW.administration_id AND b.id = NEW.bank_account_id AND b.provider IS NOT NULL) THEN
    RAISE EXCEPTION 'A payment connection needs an account at a provider' USING ERRCODE = 'check_violation';
  END IF;
  IF TG_OP = 'UPDATE' AND (NEW.id, NEW.administration_id, NEW.bank_account_id, NEW.external_account)
       IS DISTINCT FROM (OLD.id, OLD.administration_id, OLD.bank_account_id, OLD.external_account) THEN
    RAISE EXCEPTION 'The account and store of a payment connection cannot change' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;
--> statement-breakpoint
CREATE TRIGGER payment_connections_check BEFORE INSERT OR UPDATE ON payment_connections
  FOR EACH ROW EXECUTE FUNCTION app.check_payment_connection();
