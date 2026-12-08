-- Underlag via e-post: varje bolag har en egen adress, t.ex. alfaab-3f9a1c7b@kvitton.dindoman.se.
-- Den slumpade delen gör adressen svår att gissa. Den kan bytas om den spridits för brett.

CREATE FUNCTION new_inbound_token(name text) RETURNS text LANGUAGE sql VOLATILE AS $$
  SELECT coalesce(nullif(left(regexp_replace(lower(translate(name, 'åäöÅÄÖéÉüÜ', 'aaoaaoeeuu')), '[^a-z0-9]+', '', 'g'), 12), ''), 'bolag')
    || '-' || left(replace(gen_random_uuid()::text, '-', ''), 8)
$$;

ALTER TABLE clients ADD COLUMN inbound_token text;
UPDATE clients SET inbound_token = new_inbound_token(name);
ALTER TABLE clients ALTER COLUMN inbound_token SET NOT NULL;
ALTER TABLE clients ADD CONSTRAINT clients_inbound_token_key UNIQUE (inbound_token);
GRANT UPDATE (inbound_token) ON clients TO app_user;

CREATE FUNCTION clients_inbound_token() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.inbound_token IS NULL THEN NEW.inbound_token := new_inbound_token(NEW.name); END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER clients_inbound_token BEFORE INSERT ON clients FOR EACH ROW EXECUTE FUNCTION clients_inbound_token();

-- Varje mottaget mejl, med vad som blev av det. Själva mejlet sparas som original.
CREATE TABLE inbound_emails (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  client_id uuid NOT NULL REFERENCES clients(id),
  message_id text NOT NULL,
  from_addr text NOT NULL,
  subject text NOT NULL,
  storage_key text NOT NULL,
  sha256 text NOT NULL,
  document_ids uuid[] NOT NULL DEFAULT '{}',
  skipped int NOT NULL DEFAULT 0,
  note text,
  received_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (client_id, message_id)
);
ALTER TABLE inbound_emails ENABLE ROW LEVEL SECURITY;
ALTER TABLE inbound_emails FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant ON inbound_emails USING (client_id = ANY (current_client_ids())) WITH CHECK (client_id = ANY (current_client_ids()));
GRANT SELECT, INSERT ON inbound_emails TO app_user;

-- Mottagningen vet bara adressen. Den får slå upp bolaget för den, men inget mer.
CREATE FUNCTION client_for_inbound_token(token text)
RETURNS uuid LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT id FROM clients WHERE inbound_token = lower(token)
$$;
REVOKE ALL ON FUNCTION client_for_inbound_token(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION client_for_inbound_token(text) TO app_user;
