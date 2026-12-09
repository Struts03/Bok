-- Skrivspärr: när den är på skrivs inget till Fortnox utan att en människa har godkänt det.
-- held: väntar på godkännande. verify: det är osäkert om skrivningen redan finns i Fortnox; en människa avgör.
ALTER TABLE clients ADD COLUMN write_approval boolean NOT NULL DEFAULT false;
GRANT UPDATE (write_approval) ON clients TO app_user;
-- Bolag som redan finns (piloten) får spärren på. Nya bolag väljer själva.
UPDATE clients SET write_approval = true;

ALTER TABLE booking_intents DROP CONSTRAINT booking_intents_state_check;
ALTER TABLE booking_intents ADD CONSTRAINT booking_intents_state_check
  CHECK (state IN ('held', 'planned', 'sending', 'unknown', 'created', 'booked', 'failed', 'needs_human', 'verify'));
ALTER TABLE booking_intents ADD COLUMN released_by uuid REFERENCES users(id), ADD COLUMN released_at timestamptz;

-- Varje skrivning som inte en människa redan godkänt hålls kvar när spärren är på.
-- Som trigger, så att ingen väg till utkorgen kan gå förbi spärren.
CREATE FUNCTION hold_unapproved_intent() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
BEGIN
  IF NEW.state = 'planned' AND NEW.approved_by IS NULL
     AND (SELECT write_approval FROM clients WHERE id = NEW.client_id) THEN
    NEW.state := 'held';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER booking_intents_hold BEFORE INSERT ON booking_intents FOR EACH ROW EXECUTE FUNCTION hold_unapproved_intent();
