-- Lön: anställda och lönekörningar per månad. En körning fryser raderna som bokförs och deklareras.
CREATE TABLE employees (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  client_id uuid NOT NULL REFERENCES clients(id),
  name text NOT NULL,
  pnr text NOT NULL,
  is_owner boolean NOT NULL DEFAULT false,
  monthly_salary_ore bigint NOT NULL DEFAULT 0,
  tax_pct numeric(5,2) NOT NULL DEFAULT 30,
  tax_ore bigint,
  active boolean NOT NULL DEFAULT true,
  updated_by text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (client_id, pnr)
);

CREATE TABLE payroll_runs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  client_id uuid NOT NULL REFERENCES clients(id),
  period text NOT NULL,
  pay_date date NOT NULL,
  lines jsonb NOT NULL,
  voucher jsonb NOT NULL,
  status text NOT NULL DEFAULT 'booking' CHECK (status IN ('booking', 'done', 'failed')),
  voucher_ref text,
  error text,
  started_by text NOT NULL,
  started_at timestamptz NOT NULL DEFAULT now(),
  finished_at timestamptz,
  agi_filed_by text,
  agi_filed_at timestamptz,
  UNIQUE (client_id, period)
);

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['employees', 'payroll_runs']
  LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY tenant ON %I USING (client_id = ANY (current_client_ids())) WITH CHECK (client_id = ANY (current_client_ids()))', t);
  END LOOP;
END $$;
GRANT SELECT, INSERT, UPDATE ON employees, payroll_runs TO app_user;
GRANT DELETE ON payroll_runs TO app_user;
