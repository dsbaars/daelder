-- B152: a SEPA QR code on sales invoices, off by default. Final invoices keep their snapshot and stored PDF,
-- so nothing changes until an owner turns it on.

ALTER TABLE administrations ADD COLUMN sepa_qr_code boolean DEFAULT false NOT NULL;
-- The text below the code. Null: the standard text. Empty: no text.
ALTER TABLE administrations ADD COLUMN sepa_qr_text text;
