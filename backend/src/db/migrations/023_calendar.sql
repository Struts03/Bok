-- Kalenderprenumeration med bolagets tidsgränser. Länken innehåller en slumpad nyckel; bara dess hash sparas.
CREATE TABLE calendar_feeds (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  client_id uuid NOT NULL REFERENCES clients(id),
  token_hash text NOT NULL UNIQUE,
  created_by text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  revoked_at timestamptz,
  last_fetched_at timestamptz
);
CREATE UNIQUE INDEX calendar_feeds_active ON calendar_feeds (client_id) WHERE revoked_at IS NULL;
ALTER TABLE calendar_feeds ENABLE ROW LEVEL SECURITY;
ALTER TABLE calendar_feeds FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant ON calendar_feeds USING (client_id = ANY (current_client_ids())) WITH CHECK (client_id = ANY (current_client_ids()));
GRANT SELECT, INSERT, UPDATE ON calendar_feeds TO app_user;

-- Kalenderappen loggar inte in: nyckelns hash ger bolaget, och inget annat.
CREATE FUNCTION calendar_feed_client(hash text)
RETURNS uuid LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path = public AS $$
  UPDATE calendar_feeds SET last_fetched_at = now() WHERE token_hash = hash AND revoked_at IS NULL RETURNING client_id
$$;
REVOKE ALL ON FUNCTION calendar_feed_client(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION calendar_feed_client(text) TO app_user;
