-- Fler kort per bolag, t.ex. ett kreditkort med eget skuldkonto bredvid bankkortet.
-- Bankkortet finns redan som clients.company_card_account och behöver ingen rad här.
CREATE TABLE cards (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  client_id uuid NOT NULL REFERENCES clients(id),
  name text NOT NULL CHECK (length(name) BETWEEN 1 AND 60),
  last4 text CHECK (last4 ~ '^[0-9]{4}$'),
  -- debit: dras direkt från ett bankkonto. credit: samlas på kortet och betalas med en faktura.
  kind text NOT NULL CHECK (kind IN ('debit', 'credit')),
  -- Kontot som krediteras för köp med kortet, t.ex. 2890 för ett kreditkort.
  account int NOT NULL CHECK (account BETWEEN 1000 AND 2999),
  -- Texten på företagskontots utdrag när kortfakturan betalas, t.ex. "EUROCARD".
  payment_pattern text CHECK (payment_pattern IS NULL OR length(payment_pattern) BETWEEN 3 AND 60),
  active boolean NOT NULL DEFAULT true,
  created_by text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  CHECK (kind = 'credit' OR payment_pattern IS NULL),
  CHECK (kind = 'debit' OR account >= 2000)
);
ALTER TABLE cards ENABLE ROW LEVEL SECURITY;
ALTER TABLE cards FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant ON cards USING (client_id = ANY (current_client_ids())) WITH CHECK (client_id = ANY (current_client_ids()));
GRANT SELECT, INSERT, UPDATE ON cards TO app_user;

-- Kortet kvitton betalas med om inget annat anges. Null: bankkortet.
ALTER TABLE clients ADD COLUMN default_card_id uuid REFERENCES cards(id);
GRANT UPDATE (default_card_id) ON clients TO app_user;

-- Vilket kort ett kvitto betalades med (null: bankkortet), och vilket kort ett kontoutdrag gäller (null: företagskontot).
ALTER TABLE documents ADD COLUMN card_id uuid REFERENCES cards(id);
ALTER TABLE invoices ADD COLUMN card_id uuid REFERENCES cards(id);
ALTER TABLE bank_imports ADD COLUMN card_id uuid REFERENCES cards(id);
ALTER TABLE bank_transactions ADD COLUMN card_id uuid REFERENCES cards(id);
CREATE INDEX bank_transactions_card ON bank_transactions (client_id, card_id);
