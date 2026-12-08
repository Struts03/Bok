-- Verifikationer ur huvudboken (kortköp, betalningar från banken) som historik.
-- De har ingen leverantör, bara en text. name_key är texten utan datum, nummer och betalsätt,
-- och kopplas till en leverantör när ett underlag från den kommer in.
ALTER TABLE ledger_history
  ADD COLUMN kind text NOT NULL DEFAULT 'supplier_invoice' CHECK (kind IN ('supplier_invoice', 'voucher')),
  ADD COLUMN name_key text;
CREATE INDEX ledger_history_unlinked ON ledger_history (client_id, name_key) WHERE supplier_id IS NULL;
