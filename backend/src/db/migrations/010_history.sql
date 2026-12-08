-- Historik från huvudboken: hur leverantörsfakturor bokförts innan Bok kopplades in.
-- Den bokförs aldrig igen. Den används för att lära Bok konto och moms per leverantör,
-- och räknas som bevis för en regel på samma sätt som underlag Bok själv bokfört.
CREATE TABLE ledger_history (
  id bigserial PRIMARY KEY,
  client_id uuid NOT NULL REFERENCES clients(id),
  source text NOT NULL,
  external_id text NOT NULL,
  supplier_id uuid REFERENCES suppliers(id),
  supplier_orgnr text,
  supplier_name text NOT NULL,
  doc_date date NOT NULL,
  currency text NOT NULL,
  total_ore bigint NOT NULL,
  vat_ore bigint NOT NULL,
  -- Kostnadskontot, om hela kostnaden låg på ett konto. Annars null.
  account int,
  vat_rate numeric,
  imported_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (client_id, source, external_id)
);
CREATE INDEX ledger_history_supplier ON ledger_history (supplier_id, account);
ALTER TABLE ledger_history ENABLE ROW LEVEL SECURITY;
ALTER TABLE ledger_history FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant ON ledger_history USING (client_id = ANY (current_client_ids())) WITH CHECK (client_id = ANY (current_client_ids()));
GRANT SELECT, INSERT, UPDATE ON ledger_history TO app_user;
GRANT USAGE ON SEQUENCE ledger_history_id_seq TO app_user;

-- En import i taget per bolag. Den tar en stund (Fortnox tillåter 25 anrop per 5 sekunder).
CREATE TABLE history_imports (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  client_id uuid NOT NULL REFERENCES clients(id),
  status text NOT NULL CHECK (status IN ('running', 'done', 'failed')),
  from_date date NOT NULL,
  progress int NOT NULL DEFAULT 0,
  summary jsonb,
  error text,
  started_by uuid NOT NULL REFERENCES users(id),
  started_at timestamptz NOT NULL DEFAULT now(),
  finished_at timestamptz
);
CREATE UNIQUE INDEX history_imports_one_running ON history_imports (client_id) WHERE status = 'running';
ALTER TABLE history_imports ENABLE ROW LEVEL SECURITY;
ALTER TABLE history_imports FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant ON history_imports USING (client_id = ANY (current_client_ids())) WITH CHECK (client_id = ANY (current_client_ids()));
GRANT SELECT, INSERT, UPDATE ON history_imports TO app_user;

-- Regelversioner som föreslagits ur historiken, så att de kan godkännas tillsammans.
ALTER TABLE rule_versions ADD COLUMN learned_from text;
