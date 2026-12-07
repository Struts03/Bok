-- Kundens sida: kundanvändare, frågor från byrån och inbjudningar.

-- Kunden är en egen roll. En kund ser bara kundvyns endpoints, aldrig konsultens.
ALTER TABLE assignments DROP CONSTRAINT assignments_role_check;
ALTER TABLE assignments ADD CONSTRAINT assignments_role_check CHECK (role IN ('konsult', 'granskare', 'admin', 'kund'));

-- En fråga till kunden om en faktura eller ett underlag. Svaret kan vara text och/eller en ny fil.
CREATE TABLE questions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  client_id uuid NOT NULL REFERENCES clients(id),
  invoice_id uuid REFERENCES invoices(id),
  document_id uuid REFERENCES documents(id),
  text text NOT NULL,
  asked_by text NOT NULL,
  asked_by_user uuid REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  answer text,
  answer_document_id uuid REFERENCES documents(id),
  answered_by uuid REFERENCES users(id),
  answered_at timestamptz,
  CHECK (answered_at IS NULL OR answer IS NOT NULL OR answer_document_id IS NOT NULL)
);
-- Högst en obesvarad fråga per faktura och per underlag.
CREATE UNIQUE INDEX one_open_question_per_invoice ON questions (invoice_id) WHERE answered_at IS NULL AND invoice_id IS NOT NULL;
CREATE UNIQUE INDEX one_open_question_per_document ON questions (document_id) WHERE answered_at IS NULL AND document_id IS NOT NULL AND invoice_id IS NULL;
CREATE INDEX questions_client ON questions (client_id, created_at DESC);

ALTER TABLE questions ENABLE ROW LEVEL SECURITY;
ALTER TABLE questions FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant ON questions USING (client_id = ANY (current_client_ids())) WITH CHECK (client_id = ANY (current_client_ids()));
GRANT SELECT, INSERT, UPDATE ON questions TO app_user;

-- Engångslänk för att sätta lösenord. Bara hashen sparas.
CREATE TABLE invites (
  token_hash text PRIMARY KEY,
  user_id uuid NOT NULL REFERENCES users(id),
  client_id uuid NOT NULL REFERENCES clients(id),
  created_by uuid NOT NULL REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL,
  used_at timestamptz
);
CREATE INDEX invites_user ON invites (user_id);
GRANT SELECT, INSERT, UPDATE ON invites TO app_user;

-- Konsulten lägger upp kundens användare.
GRANT INSERT ON users, assignments TO app_user;
