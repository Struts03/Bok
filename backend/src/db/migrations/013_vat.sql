-- Moms: hur ofta bolaget redovisar, och Boks kontroll av varje period.
ALTER TABLE clients ADD COLUMN vat_period text NOT NULL DEFAULT 'quarter' CHECK (vat_period IN ('month', 'quarter', 'year'));
GRANT UPDATE (vat_period) ON clients TO app_user;

-- Rutorna som Bok räknat fram ur huvudboken. Räknas om när någon ber om det; den senaste gäller.
CREATE TABLE vat_reports (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  client_id uuid NOT NULL REFERENCES clients(id),
  period_start date NOT NULL,
  period_end date NOT NULL,
  boxes jsonb NOT NULL,
  warnings jsonb NOT NULL DEFAULT '[]',
  rows_count int NOT NULL,
  computed_by text NOT NULL,
  computed_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (client_id, period_start, period_end)
);
ALTER TABLE vat_reports ENABLE ROW LEVEL SECURITY;
ALTER TABLE vat_reports FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant ON vat_reports USING (client_id = ANY (current_client_ids())) WITH CHECK (client_id = ANY (current_client_ids()));
GRANT SELECT, INSERT, UPDATE ON vat_reports TO app_user;
