-- Bankrader som redan är bokförda i Fortnox (en verifikation på bankkontot med samma belopp och
-- datum nära) får status in_ledger och skapar ingen bokning. Kontoutdragets period sparas, så att
-- det går att visa att en månad är täckt.
ALTER TABLE bank_transactions DROP CONSTRAINT bank_transactions_status_check;
ALTER TABLE bank_transactions ADD CONSTRAINT bank_transactions_status_check
  CHECK (status IN ('unmatched', 'matched', 'planned', 'booked', 'awaiting_customer', 'awaiting_review', 'ignored', 'in_ledger'));
ALTER TABLE bank_transactions ADD COLUMN ledger_voucher text;
CREATE UNIQUE INDEX bank_transactions_ledger_voucher ON bank_transactions (client_id, ledger_voucher) WHERE ledger_voucher IS NOT NULL;

ALTER TABLE bank_imports ADD COLUMN period_from date, ADD COLUMN period_to date;
