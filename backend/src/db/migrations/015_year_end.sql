-- Bokslutet: utkastet (periodiseringar och val) och bokföringen av bokslutsverifikationerna i Fortnox.

CREATE TABLE year_end_drafts (
  client_id uuid NOT NULL REFERENCES clients(id),
  year_id text NOT NULL,
  -- Periodiseringar, underskott, statslåneränta, avsättning och om avskrivningar ska göras.
  inputs jsonb NOT NULL,
  updated_by text NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (client_id, year_id)
);

-- En bokföring av bokslutet. Verifikationerna fryses när den startar, så att ett nytt försök
-- efter ett avbrott skickar samma sak och hittar det som redan skapats via vårt id.
CREATE TABLE year_end_postings (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  client_id uuid NOT NULL REFERENCES clients(id),
  year_id text NOT NULL,
  vouchers jsonb NOT NULL,
  -- Fortnox nummer per verifikation, i samma ordning. null för det som inte är skapat än.
  refs jsonb NOT NULL DEFAULT '[]',
  status text NOT NULL DEFAULT 'booking' CHECK (status IN ('booking', 'done', 'failed')),
  error text,
  started_by text NOT NULL,
  started_at timestamptz NOT NULL DEFAULT now(),
  finished_at timestamptz
);
CREATE UNIQUE INDEX year_end_postings_one ON year_end_postings (client_id, year_id);

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['year_end_drafts', 'year_end_postings']
  LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY tenant ON %I USING (client_id = ANY (current_client_ids())) WITH CHECK (client_id = ANY (current_client_ids()))', t);
  END LOOP;
END $$;
GRANT SELECT, INSERT, UPDATE ON year_end_drafts, year_end_postings TO app_user;
-- Bara ett misslyckat försök utan något skapat i Fortnox tas bort, så att utkastet kan ändras.
GRANT DELETE ON year_end_postings TO app_user;
