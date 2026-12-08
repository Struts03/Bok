-- Boks kopia av huvudboken: räkenskapsår, kontoplan med ingående balans, och alla verifikationer.
-- Verifikationer ändras inte i efterhand i Fortnox (de rättas med nya), så kopian fylls bara på.
-- Allt som räknas på hela bokföringen (avstämning, bokslut, deklaration) läser härifrån.
CREATE TABLE ledger_years (
  client_id uuid NOT NULL REFERENCES clients(id),
  year_id text NOT NULL,
  from_date date NOT NULL,
  to_date date NOT NULL,
  PRIMARY KEY (client_id, year_id)
);
CREATE TABLE ledger_accounts (
  client_id uuid NOT NULL REFERENCES clients(id),
  year_id text NOT NULL,
  number int NOT NULL,
  name text NOT NULL,
  -- Ingående balans (debet positiv). null om huvudboken inte angav den.
  ib_ore bigint,
  sru text,
  PRIMARY KEY (client_id, year_id, number),
  FOREIGN KEY (client_id, year_id) REFERENCES ledger_years (client_id, year_id)
);
CREATE TABLE ledger_vouchers (
  id bigserial PRIMARY KEY,
  client_id uuid NOT NULL REFERENCES clients(id),
  year_id text NOT NULL,
  external_id text NOT NULL,
  voucher_date date NOT NULL,
  description text NOT NULL,
  reference_type text,
  UNIQUE (client_id, external_id),
  FOREIGN KEY (client_id, year_id) REFERENCES ledger_years (client_id, year_id)
);
CREATE TABLE ledger_rows (
  id bigserial PRIMARY KEY,
  client_id uuid NOT NULL REFERENCES clients(id),
  voucher_id bigint NOT NULL REFERENCES ledger_vouchers(id),
  account int NOT NULL,
  debit_ore bigint NOT NULL,
  credit_ore bigint NOT NULL
);
CREATE INDEX ledger_rows_account ON ledger_rows (client_id, account);
CREATE INDEX ledger_vouchers_date ON ledger_vouchers (client_id, voucher_date);

CREATE TABLE ledger_syncs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  client_id uuid NOT NULL REFERENCES clients(id),
  status text NOT NULL CHECK (status IN ('running', 'done', 'failed')),
  progress int NOT NULL DEFAULT 0,
  new_vouchers int NOT NULL DEFAULT 0,
  error text,
  started_by text NOT NULL,
  started_at timestamptz NOT NULL DEFAULT now(),
  finished_at timestamptz
);
CREATE UNIQUE INDEX ledger_syncs_one_running ON ledger_syncs (client_id) WHERE status = 'running';

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['ledger_years','ledger_accounts','ledger_vouchers','ledger_rows','ledger_syncs']
  LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY tenant ON %I USING (client_id = ANY (current_client_ids())) WITH CHECK (client_id = ANY (current_client_ids()))', t);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE ON %I TO app_user', t);
  END LOOP;
END $$;
GRANT USAGE ON SEQUENCE ledger_vouchers_id_seq, ledger_rows_id_seq TO app_user;

-- Workern får se vilka bolag som har Fortnox kopplat och saknar en färsk hämtning, men inget mer.
CREATE FUNCTION clients_needing_ledger_sync(max_age interval)
RETURNS TABLE (client_id uuid) LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT c.client_id FROM ledger_connections c
  WHERE c.refresh_token_enc IS NOT NULL
    AND NOT EXISTS (SELECT 1 FROM ledger_syncs s WHERE s.client_id = c.client_id AND (s.status = 'running' OR s.started_at > now() - max_age))
$$;
REVOKE ALL ON FUNCTION clients_needing_ledger_sync(interval) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clients_needing_ledger_sync(interval) TO app_user;
