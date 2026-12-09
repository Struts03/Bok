-- Underlag som hämtas från Fortnox inkorg.
ALTER TABLE documents DROP CONSTRAINT documents_channel_check;
ALTER TABLE documents ADD CONSTRAINT documents_channel_check CHECK (channel IN ('email', 'upload', 'photo', 'peppol', 'fortnox'));
-- Filens id i inkorgen. Vid bokföring kopplas den filen i stället för att en kopia laddas upp.
ALTER TABLE documents ADD COLUMN ledger_file_id text;

-- Varje fil i inkorgen som Bok sett, så att den bara hämtas en gång.
CREATE TABLE fortnox_inbox_files (
  client_id uuid NOT NULL REFERENCES clients(id),
  file_id text NOT NULL,
  name text NOT NULL,
  folder text NOT NULL,
  status text NOT NULL CHECK (status IN ('imported', 'duplicate', 'skipped')),
  reason text,
  document_id uuid REFERENCES documents(id),
  seen_at timestamptz NOT NULL DEFAULT now(),
  -- När filen inte längre låg i inkorgen, dvs. kopplades eller togs bort i Fortnox.
  gone_at timestamptz,
  PRIMARY KEY (client_id, file_id)
);
ALTER TABLE fortnox_inbox_files ENABLE ROW LEVEL SECURITY;
ALTER TABLE fortnox_inbox_files FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant ON fortnox_inbox_files USING (client_id = ANY (current_client_ids())) WITH CHECK (client_id = ANY (current_client_ids()));
GRANT SELECT, INSERT, UPDATE ON fortnox_inbox_files TO app_user;

ALTER TABLE clients ADD COLUMN fortnox_inbox_checked_at timestamptz;
GRANT UPDATE (fortnox_inbox_checked_at) ON clients TO app_user;

-- Bolag med Fortnox kopplat vars inkorg inte setts på en stund.
CREATE FUNCTION clients_needing_inbox_check(max_age interval)
RETURNS TABLE (client_id uuid) LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT c.client_id FROM ledger_connections c JOIN clients k ON k.id = c.client_id
  WHERE c.refresh_token_enc IS NOT NULL
    AND (k.fortnox_inbox_checked_at IS NULL OR k.fortnox_inbox_checked_at < now() - max_age)
$$;
REVOKE ALL ON FUNCTION clients_needing_inbox_check(interval) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clients_needing_inbox_check(interval) TO app_user;
