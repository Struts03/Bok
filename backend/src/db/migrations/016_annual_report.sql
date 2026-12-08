-- Årsredovisningen: texterna och valen som inte finns i bokföringen (verksamhet, säte, väsentliga
-- händelser, medelantal anställda, utdelning och underskrifter).
CREATE TABLE annual_report_drafts (
  client_id uuid NOT NULL REFERENCES clients(id),
  year_id text NOT NULL,
  inputs jsonb NOT NULL,
  updated_by text NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (client_id, year_id)
);
ALTER TABLE annual_report_drafts ENABLE ROW LEVEL SECURITY;
ALTER TABLE annual_report_drafts FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant ON annual_report_drafts USING (client_id = ANY (current_client_ids())) WITH CHECK (client_id = ANY (current_client_ids()));
GRANT SELECT, INSERT, UPDATE ON annual_report_drafts TO app_user;
