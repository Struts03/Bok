-- En automatisk bokning som visade sig vara fel. Rättelsen görs i Fortnox; här sparas att det
-- hände, så att utfallet går att mäta och regeln kan sättas på förslag igen.
CREATE TABLE auto_errors (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  client_id uuid NOT NULL REFERENCES clients(id),
  invoice_id uuid NOT NULL UNIQUE REFERENCES invoices(id),
  intent_id uuid NOT NULL REFERENCES booking_intents(id),
  kind text NOT NULL CHECK (kind IN ('account', 'amount', 'vat', 'date', 'supplier', 'not_accounting', 'duplicate', 'other')),
  note text,
  reported_by uuid NOT NULL REFERENCES users(id),
  rule_version_id uuid REFERENCES rule_versions(id),
  created_at timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE auto_errors ENABLE ROW LEVEL SECURITY;
ALTER TABLE auto_errors FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant ON auto_errors USING (client_id = ANY (current_client_ids())) WITH CHECK (client_id = ANY (current_client_ids()));
GRANT SELECT, INSERT ON auto_errors TO app_user;
