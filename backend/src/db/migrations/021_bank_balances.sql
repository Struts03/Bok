-- Saldo vid dagens slut enligt bankens kontoutdrag, för avstämning mot bankkontot i bokföringen.
-- Bara företagskontot (card_id NULL) används för avstämningen än så länge.
CREATE TABLE bank_balances (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  client_id uuid NOT NULL REFERENCES clients(id),
  card_id uuid REFERENCES cards(id),
  balance_date date NOT NULL,
  balance_ore bigint NOT NULL,
  import_id uuid REFERENCES bank_imports(id),
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX bank_balances_day ON bank_balances (client_id, coalesce(card_id, '00000000-0000-0000-0000-000000000000'::uuid), balance_date);
ALTER TABLE bank_balances ENABLE ROW LEVEL SECURITY;
ALTER TABLE bank_balances FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant ON bank_balances USING (client_id = ANY (current_client_ids())) WITH CHECK (client_id = ANY (current_client_ids()));
GRANT SELECT, INSERT, UPDATE ON bank_balances TO app_user;
