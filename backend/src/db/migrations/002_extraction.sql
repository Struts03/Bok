-- Tolkning av underlag: status per dokument, och en kö som workern kan läsa trots RLS.
ALTER TABLE documents
  ADD COLUMN extraction_status text NOT NULL DEFAULT 'pending'
    CHECK (extraction_status IN ('pending', 'done', 'needs_human', 'failed')),
  ADD COLUMN extraction_attempts int NOT NULL DEFAULT 0,
  ADD COLUMN extraction_lease_until timestamptz,
  ADD COLUMN extraction_note text,
  ADD COLUMN extraction jsonb,
  ADD COLUMN page_sizes jsonb;

CREATE INDEX documents_extraction_pending ON documents (received_at) WHERE extraction_status = 'pending';

-- Workern får se vilka dokument som väntar, men bara id och klient.
CREATE FUNCTION pending_documents(max_rows int)
RETURNS TABLE (id uuid, client_id uuid) LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT id, client_id FROM documents
  WHERE extraction_status = 'pending'
    AND (extraction_lease_until IS NULL OR extraction_lease_until < now())
  ORDER BY received_at
  LIMIT max_rows
$$;
REVOKE ALL ON FUNCTION pending_documents(int) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION pending_documents(int) TO app_user;
