-- Inbetalningar från kunder registreras på kundfakturan i huvudboken, via utkorgen.
ALTER TABLE booking_intents DROP CONSTRAINT booking_intents_kind_check;
ALTER TABLE booking_intents ADD CONSTRAINT booking_intents_kind_check CHECK (kind IN ('supplier_invoice', 'voucher', 'supplier_payment', 'customer_payment'));
