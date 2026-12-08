-- Kontoförslag från tolkningen (LLM) för leverantörer utan regel: konto, BAS-namn, motivering och säkerhet.
-- Ett förslag bokför aldrig något själv. Det fylls bara i när en människa godkänner.
ALTER TABLE invoices ADD COLUMN account_suggestion jsonb;
