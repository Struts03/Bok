-- Banken: kontoutdrag, matchning mot fakturor och kvitton, och bankregler för rader utan underlag.

ALTER TABLE clients
  -- Bokföringskontot för bankkontot som kontoutdragen gäller.
  ADD COLUMN bank_account int NOT NULL DEFAULT 1930 CHECK (bank_account BETWEEN 1000 AND 1999),
  -- Så många dagar väntar vi på ett kvitto innan kunden får en fråga.
  ADD COLUMN missing_receipt_days int NOT NULL DEFAULT 5 CHECK (missing_receipt_days BETWEEN 0 AND 60);
GRANT UPDATE (bank_account, missing_receipt_days) ON clients TO app_user;

CREATE TABLE bank_imports (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  client_id uuid NOT NULL REFERENCES clients(id),
  filename text NOT NULL,
  format text NOT NULL CHECK (format IN ('camt053', 'csv')),
  sha256 text NOT NULL,
  rows_total int NOT NULL,
  rows_new int NOT NULL,
  rows_skipped int NOT NULL,
  imported_by text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

-- Regel för bankrader utan underlag, t.ex. "AVGIFT" → 6570. Ändras inte i efterhand:
-- en ny regel ersätter en gammal, och läget pausas i stället för att raderas.
CREATE TABLE bank_rules (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  client_id uuid NOT NULL REFERENCES clients(id),
  pattern text NOT NULL CHECK (length(pattern) BETWEEN 3 AND 60),
  direction text NOT NULL CHECK (direction IN ('in', 'out')),
  account int NOT NULL CHECK (account BETWEEN 1000 AND 8999),
  vat_rate numeric NOT NULL DEFAULT 0 CHECK (vat_rate IN (0, 6, 12, 25)),
  mode text NOT NULL DEFAULT 'suggest' CHECK (mode IN ('suggest', 'auto', 'paused')),
  proposed_by uuid NOT NULL REFERENCES users(id),
  approved_by uuid REFERENCES users(id),
  approved_at timestamptz,
  self_approved boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now(),
  CHECK (direction = 'out' OR vat_rate = 0),
  CHECK (mode <> 'auto' OR approved_by IS NOT NULL),
  CONSTRAINT bank_rules_four_eyes CHECK (approved_by IS NULL OR approved_by <> proposed_by OR self_approved)
);
CREATE UNIQUE INDEX bank_rules_one_active ON bank_rules (client_id, direction, upper(pattern)) WHERE mode <> 'paused';

CREATE TABLE bank_transactions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  client_id uuid NOT NULL REFERENCES clients(id),
  import_id uuid NOT NULL REFERENCES bank_imports(id),
  fingerprint text NOT NULL,
  booking_date date NOT NULL,
  amount_ore bigint NOT NULL CHECK (amount_ore <> 0),
  text text NOT NULL,
  reference text,
  status text NOT NULL DEFAULT 'unmatched' CHECK (status IN ('unmatched', 'matched', 'planned', 'booked', 'awaiting_customer', 'awaiting_review', 'ignored')),
  -- Senaste matchningen: vad raden verkar vara och varför.
  match jsonb,
  -- Kvittot eller leverantörsfakturan raden hör till.
  invoice_id uuid REFERENCES invoices(id),
  bank_rule_id uuid REFERENCES bank_rules(id),
  -- Satt när en människa har avgjort raden. Matchningen rör den inte då.
  decided_by uuid REFERENCES users(id),
  note text,
  version int NOT NULL DEFAULT 1,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (client_id, fingerprint)
);
-- Ett kvitto eller en faktura kan bara höra till en bankrad.
CREATE UNIQUE INDEX bank_transactions_one_per_invoice ON bank_transactions (invoice_id) WHERE invoice_id IS NOT NULL;
CREATE INDEX bank_transactions_open ON bank_transactions (client_id, booking_date) WHERE status IN ('unmatched', 'awaiting_customer', 'awaiting_review');

-- Utkorgen bokför också bankrader: betalning av leverantörsfaktura eller verifikation enligt bankregel.
ALTER TABLE booking_intents ADD COLUMN bank_transaction_id uuid REFERENCES bank_transactions(id);
ALTER TABLE booking_intents DROP CONSTRAINT booking_intents_kind_check;
ALTER TABLE booking_intents ADD CONSTRAINT booking_intents_kind_check CHECK (kind IN ('supplier_invoice', 'voucher', 'supplier_payment'));
CREATE UNIQUE INDEX one_active_intent_per_bank_transaction ON booking_intents (bank_transaction_id)
  WHERE bank_transaction_id IS NOT NULL AND state <> 'failed';

-- Frågor till kunden kan gälla en bankrad: "kvitto saknas".
ALTER TABLE questions ADD COLUMN bank_transaction_id uuid REFERENCES bank_transactions(id);
CREATE UNIQUE INDEX one_open_question_per_bank_transaction ON questions (bank_transaction_id) WHERE answered_at IS NULL AND bank_transaction_id IS NOT NULL;

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['bank_imports', 'bank_rules', 'bank_transactions']
  LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY tenant ON %I USING (client_id = ANY (current_client_ids())) WITH CHECK (client_id = ANY (current_client_ids()))', t);
  END LOOP;
END $$;
GRANT SELECT, INSERT, UPDATE ON bank_imports, bank_rules, bank_transactions TO app_user;

-- Workern får se vilka bolag som har bankrader att matcha, men inget mer.
CREATE FUNCTION clients_with_open_bank_transactions(max_rows int)
RETURNS TABLE (client_id uuid) LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT DISTINCT client_id FROM bank_transactions
  WHERE status IN ('unmatched', 'awaiting_customer', 'awaiting_review', 'matched') AND decided_by IS NULL
  LIMIT max_rows
$$;
REVOKE ALL ON FUNCTION clients_with_open_bank_transactions(int) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clients_with_open_bank_transactions(int) TO app_user;
