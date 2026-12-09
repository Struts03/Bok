-- Balansräkningen per ett bokslutsdatum (t.ex. från redovisningskonsulten) som facit för Fortnox
-- utgående saldon och nästa års ingående balanser. En per bolag och datum.
CREATE TABLE opening_facits (
  client_id uuid NOT NULL REFERENCES clients(id),
  as_of date NOT NULL,
  accounts jsonb NOT NULL,
  filename text NOT NULL,
  source text NOT NULL,
  uploaded_by text NOT NULL,
  uploaded_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (client_id, as_of)
);
ALTER TABLE opening_facits ENABLE ROW LEVEL SECURITY;
ALTER TABLE opening_facits FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant ON opening_facits USING (client_id = ANY (current_client_ids())) WITH CHECK (client_id = ANY (current_client_ids()));
GRANT SELECT, INSERT, UPDATE, DELETE ON opening_facits TO app_user;
