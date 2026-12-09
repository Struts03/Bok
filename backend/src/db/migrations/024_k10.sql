-- K10 per inkomstår: ägarens utdelning under året, om den inte ska läsas ur bokföringen.
CREATE TABLE k10_inputs (
  client_id uuid NOT NULL REFERENCES clients(id),
  year int NOT NULL,
  dividend_ore bigint,
  updated_by text NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (client_id, year)
);
ALTER TABLE k10_inputs ENABLE ROW LEVEL SECURITY;
ALTER TABLE k10_inputs FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant ON k10_inputs USING (client_id = ANY (current_client_ids())) WITH CHECK (client_id = ANY (current_client_ids()));
GRANT SELECT, INSERT, UPDATE ON k10_inputs TO app_user;
