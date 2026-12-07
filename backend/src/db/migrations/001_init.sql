-- Grundschema. Alla tabeller med klientdata har client_id och skyddas av RLS.
-- Appen ansluter som app_user och sätter app.client_ids till de klienter
-- användaren har behörighet till (se src/db/pool.ts).

CREATE EXTENSION IF NOT EXISTS pgcrypto;

CREATE TABLE firms (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name text NOT NULL
);

CREATE TABLE clients (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  firm_id uuid NOT NULL REFERENCES firms(id),
  name text NOT NULL,
  orgnr text NOT NULL,
  -- Gränser för automatisk bokföring, i öre.
  auto_limit_ore bigint NOT NULL DEFAULT 2500000,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (firm_id, orgnr)
);

CREATE TABLE users (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  firm_id uuid NOT NULL REFERENCES firms(id),
  name text NOT NULL,
  email text NOT NULL UNIQUE
);

CREATE TABLE assignments (
  user_id uuid NOT NULL REFERENCES users(id),
  client_id uuid NOT NULL REFERENCES clients(id),
  role text NOT NULL CHECK (role IN ('konsult', 'granskare', 'admin')),
  PRIMARY KEY (user_id, client_id)
);

-- En koppling per klient till huvudboken. Token lagras krypterade.
CREATE TABLE ledger_connections (
  client_id uuid PRIMARY KEY REFERENCES clients(id),
  provider text NOT NULL CHECK (provider IN ('fortnox')),
  access_token_enc text,
  refresh_token_enc text,
  access_expires_at timestamptz,
  scopes text,
  connected_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

-- Originalunderlag. Samma fil två gånger för samma klient ger samma rad.
CREATE TABLE documents (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  client_id uuid NOT NULL REFERENCES clients(id),
  sha256 text NOT NULL,
  storage_key text NOT NULL,
  filename text NOT NULL,
  mime text NOT NULL,
  size_bytes bigint NOT NULL,
  channel text NOT NULL CHECK (channel IN ('email', 'upload', 'photo', 'peppol')),
  doc_type text CHECK (doc_type IN ('supplier_invoice', 'receipt', 'credit_note', 'reminder', 'customer_invoice', 'statement', 'contract', 'not_accounting', 'unreadable')),
  received_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (client_id, sha256)
);

CREATE TABLE suppliers (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  client_id uuid NOT NULL REFERENCES clients(id),
  orgnr text NOT NULL,
  name text NOT NULL,
  bankgiro text,
  ledger_supplier_no text,
  bank_details_verified_by uuid REFERENCES users(id),
  bank_details_verified_at timestamptz,
  UNIQUE (client_id, orgnr)
);

CREATE TABLE invoices (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  client_id uuid NOT NULL REFERENCES clients(id),
  document_id uuid NOT NULL UNIQUE REFERENCES documents(id),
  kind text NOT NULL CHECK (kind IN ('invoice', 'credit_note')),
  supplier_id uuid REFERENCES suppliers(id),
  supplier_orgnr text NOT NULL,
  supplier_name text NOT NULL,
  invoice_no text NOT NULL,
  credit_for_invoice_no text,
  invoice_date date NOT NULL,
  due_date date,
  currency text NOT NULL DEFAULT 'SEK',
  net_ore bigint NOT NULL,
  vat_ore bigint NOT NULL,
  total_ore bigint NOT NULL,
  vat_rates numeric[] NOT NULL,
  buyer_orgnr text,
  bankgiro text,
  ocr text,
  status text NOT NULL DEFAULT 'extracted' CHECK (status IN ('extracted', 'proposed', 'auto_approved', 'awaiting_review', 'awaiting_customer', 'blocked', 'approved', 'booked', 'rejected', 'duplicate')),
  version int NOT NULL DEFAULT 1,
  created_at timestamptz NOT NULL DEFAULT now(),
  -- Logisk dubblettkontroll: samma leverantör och fakturanummer får bara finnas en gång.
  UNIQUE (client_id, supplier_orgnr, kind, invoice_no)
);

-- Varje utläst värde med var i underlaget det kommer ifrån.
CREATE TABLE extracted_fields (
  id bigserial PRIMARY KEY,
  client_id uuid NOT NULL REFERENCES clients(id),
  invoice_id uuid NOT NULL REFERENCES invoices(id),
  name text NOT NULL,
  value text NOT NULL,
  page int,
  bbox jsonb,
  source_text text,
  method text NOT NULL,
  confidence numeric
);

CREATE TABLE rules (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  client_id uuid NOT NULL REFERENCES clients(id),
  supplier_id uuid NOT NULL REFERENCES suppliers(id),
  UNIQUE (client_id, supplier_id)
);

-- Regler ändras aldrig på plats. Varje ändring är en ny version.
CREATE TABLE rule_versions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  client_id uuid NOT NULL REFERENCES clients(id),
  rule_id uuid NOT NULL REFERENCES rules(id),
  version int NOT NULL,
  account int NOT NULL,
  vat_rate numeric NOT NULL,
  limit_ore bigint,
  mode text NOT NULL CHECK (mode IN ('shadow', 'suggest', 'auto', 'paused')),
  proposed_by uuid NOT NULL REFERENCES users(id),
  approved_by uuid REFERENCES users(id),
  approved_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (rule_id, version),
  -- Fyraögonsprincipen: den som föreslår får inte godkänna.
  CHECK (approved_by IS NULL OR approved_by <> proposed_by),
  -- Läget auto kräver ett godkännande.
  CHECK (mode <> 'auto' OR approved_by IS NOT NULL)
);

CREATE TABLE proposals (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  client_id uuid NOT NULL REFERENCES clients(id),
  invoice_id uuid NOT NULL REFERENCES invoices(id),
  rule_version_id uuid REFERENCES rule_versions(id),
  lines jsonb NOT NULL,
  checks jsonb NOT NULL,
  outcome text NOT NULL CHECK (outcome IN ('auto', 'ask_customer', 'consultant', 'block')),
  reasons text[] NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

-- Utkorgen och skuggboken: det vi tänker bokföra, med eget id (marker) som
-- skrivs in i Fortnox så att vi kan hitta bokningen efter en timeout.
CREATE TABLE booking_intents (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  client_id uuid NOT NULL REFERENCES clients(id),
  invoice_id uuid REFERENCES invoices(id),
  proposal_id uuid REFERENCES proposals(id),
  corrects_intent_id uuid REFERENCES booking_intents(id),
  marker text NOT NULL UNIQUE,
  kind text NOT NULL CHECK (kind IN ('supplier_invoice', 'voucher')),
  payload jsonb NOT NULL,
  state text NOT NULL DEFAULT 'planned' CHECK (state IN ('planned', 'sending', 'unknown', 'created', 'booked', 'failed', 'needs_human')),
  send_attempts int NOT NULL DEFAULT 0,
  reconcile_attempts int NOT NULL DEFAULT 0,
  ledger_ref jsonb,
  file_attached boolean NOT NULL DEFAULT false,
  -- Den worker som arbetar med raden håller ett lås till lease_until.
  lease_until timestamptz,
  last_error text,
  approved_by uuid REFERENCES users(id),
  state_changed_at timestamptz NOT NULL DEFAULT now(),
  created_at timestamptz NOT NULL DEFAULT now()
);

-- Högst en aktiv bokning per faktura, oavsett hur många som klickar samtidigt.
CREATE UNIQUE INDEX one_active_intent_per_invoice ON booking_intents (invoice_id)
  WHERE invoice_id IS NOT NULL AND state <> 'failed';

CREATE INDEX booking_intents_work ON booking_intents (state, state_changed_at);

-- Händelselogg som bara går att lägga till i.
CREATE TABLE audit_events (
  id bigserial PRIMARY KEY,
  client_id uuid NOT NULL REFERENCES clients(id),
  actor text NOT NULL,
  entity text NOT NULL,
  entity_id text NOT NULL,
  action text NOT NULL,
  data jsonb,
  at timestamptz NOT NULL DEFAULT now()
);

CREATE FUNCTION audit_events_append_only() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'audit_events går bara att lägga till i';
END $$;

CREATE TRIGGER audit_events_no_change BEFORE UPDATE OR DELETE ON audit_events
  FOR EACH ROW EXECUTE FUNCTION audit_events_append_only();

-- Radnivåsäkerhet: app_user ser bara klienter i app.client_ids.
CREATE FUNCTION current_client_ids() RETURNS uuid[] LANGUAGE sql STABLE AS $$
  SELECT coalesce(string_to_array(nullif(current_setting('app.client_ids', true), ''), ',')::uuid[], '{}')
$$;

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['ledger_connections','documents','suppliers','invoices','extracted_fields','rules','rule_versions','proposals','booking_intents','audit_events']
  LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY tenant ON %I USING (client_id = ANY (current_client_ids())) WITH CHECK (client_id = ANY (current_client_ids()))', t);
  END LOOP;
END $$;

ALTER TABLE clients ENABLE ROW LEVEL SECURITY;
ALTER TABLE clients FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant ON clients USING (id = ANY (current_client_ids()));

GRANT SELECT ON firms, users, assignments TO app_user;
GRANT SELECT ON clients TO app_user;
GRANT SELECT, INSERT, UPDATE ON ledger_connections, documents, suppliers, invoices, extracted_fields,
  rules, rule_versions, proposals, booking_intents TO app_user;
GRANT SELECT, INSERT ON audit_events TO app_user;
GRANT USAGE ON ALL SEQUENCES IN SCHEMA public TO app_user;

-- Utkorgens worker får se vilka bokningar som väntar, men bara id och klient.
-- Själva arbetet görs sedan i en session avgränsad till den klienten.
CREATE FUNCTION pending_booking_intents(max_rows int)
RETURNS TABLE (id uuid, client_id uuid) LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT id, client_id FROM booking_intents
  WHERE state IN ('planned', 'sending', 'unknown', 'created')
    AND (lease_until IS NULL OR lease_until < now())
  ORDER BY state_changed_at
  LIMIT max_rows
$$;
REVOKE ALL ON FUNCTION pending_booking_intents(int) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION pending_booking_intents(int) TO app_user;
