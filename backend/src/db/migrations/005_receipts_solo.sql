-- Kvitton och ensamläge.

-- Kvitton ligger bland fakturorna, så att kö, källor, regler och frågor fungerar likadant.
-- De bokförs som verifikation mot betalkontot i stället för som leverantörsfaktura.
ALTER TABLE invoices DROP CONSTRAINT invoices_kind_check;
ALTER TABLE invoices ADD CONSTRAINT invoices_kind_check CHECK (kind IN ('invoice', 'credit_note', 'receipt'));
ALTER TABLE invoices ADD COLUMN paid_with text CHECK (paid_with IN ('company_card', 'own_money'));
-- Det kunden angav vid uppladdningen.
ALTER TABLE documents ADD COLUMN paid_with text CHECK (paid_with IN ('company_card', 'own_money'));

-- Inställningar per bolag.
ALTER TABLE clients
  ADD COLUMN receipt_series text NOT NULL DEFAULT 'A' CHECK (receipt_series ~ '^[A-Z]{1,2}$'),
  ADD COLUMN company_card_account int NOT NULL DEFAULT 1930 CHECK (company_card_account BETWEEN 1000 AND 2999),
  ADD COLUMN own_money_account int NOT NULL DEFAULT 2893 CHECK (own_money_account BETWEEN 1000 AND 2999),
  ADD COLUMN receipt_paid_with_default text NOT NULL DEFAULT 'company_card' CHECK (receipt_paid_with_default IN ('company_card', 'own_money')),
  -- Ensamläge: ägaren får godkänna sin egen regel, men bara med historik som visar att regeln stämmer.
  ADD COLUMN solo_mode boolean NOT NULL DEFAULT false;
GRANT UPDATE (receipt_series, company_card_account, own_money_account, receipt_paid_with_default, solo_mode, auto_limit_ore) ON clients TO app_user;

-- Fyraögon gäller fortfarande, utom när en version uttryckligen godkänts i ensamläge.
ALTER TABLE rule_versions ADD COLUMN self_approved boolean NOT NULL DEFAULT false;
ALTER TABLE rule_versions DROP CONSTRAINT rule_versions_check;
ALTER TABLE rule_versions ADD CONSTRAINT rule_versions_four_eyes CHECK (approved_by IS NULL OR approved_by <> proposed_by OR self_approved);
