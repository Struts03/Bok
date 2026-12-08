-- Delägarens uppgifter för lön eller utdelning (3:12): ägarandel, sparat utdelningsutrymme,
-- kommunalskatt och prognos. En rad per bolag.
CREATE TABLE owner_tax_inputs (
  client_id uuid PRIMARY KEY REFERENCES clients(id),
  inputs jsonb NOT NULL,
  updated_by text NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE owner_tax_inputs ENABLE ROW LEVEL SECURITY;
ALTER TABLE owner_tax_inputs FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant ON owner_tax_inputs USING (client_id = ANY (current_client_ids())) WITH CHECK (client_id = ANY (current_client_ids()));
GRANT SELECT, INSERT, UPDATE ON owner_tax_inputs TO app_user;
