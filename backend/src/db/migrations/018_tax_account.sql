-- Skattekontot: transaktioner inklistrade från Skatteverkets e-tjänst, och vad som bokförts av dem.
CREATE TABLE tax_account_imports (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  client_id uuid NOT NULL REFERENCES clients(id),
  -- Saldot på skattekontot enligt sista raden, om det fanns med.
  balance_ore bigint,
  balance_date date,
  rows_new int NOT NULL,
  imported_by text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE tax_account_entries (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  client_id uuid NOT NULL REFERENCES clients(id),
  import_id uuid NOT NULL REFERENCES tax_account_imports(id),
  entry_date date NOT NULL,
  text text NOT NULL,
  amount_ore bigint NOT NULL,
  -- Datum, text, belopp och löpnummer bland likadana rader, så att samma rad inte läses in två gånger.
  fingerprint text NOT NULL,
  status text NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'booked', 'ignored')),
  voucher_ref text,
  decided_by text,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (client_id, fingerprint)
);

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['tax_account_imports', 'tax_account_entries']
  LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY tenant ON %I USING (client_id = ANY (current_client_ids())) WITH CHECK (client_id = ANY (current_client_ids()))', t);
  END LOOP;
END $$;
GRANT SELECT, INSERT, UPDATE ON tax_account_imports, tax_account_entries TO app_user;
