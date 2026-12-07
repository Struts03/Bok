import { describe, expect, it } from 'vitest';
import { decide } from '../src/domain/decision.js';
import { parseSek, vatOn } from '../src/domain/money.js';
import type { DecisionContext, InvoiceFacts } from '../src/domain/types.js';
import { assertBalanced, correctionLines, supplierInvoiceLines } from '../src/domain/voucher.js';

// Syntetiskt exempel från planen: Nordisk Kontorsservice, faktura 4711.
const facts = (o: Partial<InvoiceFacts> = {}): InvoiceFacts => ({
  kind: 'invoice', supplierOrgnr: '556000-0001', supplierName: 'Nordisk Kontorsservice AB', invoiceNo: '4711',
  invoiceDate: '2026-11-03', dueDate: '2026-12-03', currency: 'SEK', netOre: 800000, vatOre: 200000, totalOre: 1000000,
  vatRates: [25], buyerOrgnr: '559100-1001', bankgiro: '5555-1234', ocr: '47110012', channel: 'email',
  fields: ['supplierOrgnr', 'invoiceNo', 'invoiceDate', 'netOre', 'vatOre', 'totalOre'].map((name) => ({ name, hasSource: true, confidence: 0.99, methodsAgree: true })),
  ...o,
});
const ctx = (o: Partial<DecisionContext> = {}): DecisionContext => ({
  client: { orgnr: '559100-1001', autoLimitOre: 2500000 },
  supplier: { bankgiro: '5555-1234' },
  rule: { id: 'r1', version: 3, account: 6110, vatRate: 25, mode: 'auto' },
  lockedThrough: '2026-10-31', duplicate: 'none', supplierMedianOre: 1000000, minFieldConfidence: 0.9,
  ...o,
});

describe('belopp', () => {
  it('tolkar svenska belopp till öre', () => {
    expect(parseSek('12 500,00')).toBe(1250000);
    expect(parseSek('−4 100,00')).toBe(-410000);
    expect(parseSek('99.5')).toBe(9950);
    expect(() => parseSek('12,345')).toThrow();
  });
  it('räknar moms utan flyttalsfel', () => {
    expect(vatOn(800000, 25)).toBe(200000);
    expect(vatOn(120000, 12)).toBe(14400);
    expect(vatOn(114048, 25)).toBe(28512);
    expect(vatOn(-328000, 25)).toBe(-82000);
  });
});

describe('beslutstabellen', () => {
  it('bokför automatiskt när allt stämmer', () => {
    const d = decide(facts(), ctx());
    expect(d.outcome).toBe('auto');
    expect(d.reasons).toEqual([]);
  });
  it('högt AI-värde räcker inte: utan regel i läge auto blir det konsult', () => {
    expect(decide(facts(), ctx({ rule: undefined })).outcome).toBe('consultant');
    expect(decide(facts(), ctx({ rule: { id: 'r1', version: 3, account: 6110, vatRate: 25, mode: 'suggest' } })).reasons).toContain('RULE_NOT_AUTO');
  });
  it('blockerar ändrat bankgiro', () => {
    const d = decide(facts({ bankgiro: '5555-9876' }), ctx());
    expect(d.outcome).toBe('block');
    expect(d.reasons[0]).toBe('BANK_DETAILS_CHANGED');
  });
  it('blockerar säker dubblett, låst period, fel köpare och fel summa', () => {
    expect(decide(facts(), ctx({ duplicate: 'certain' })).outcome).toBe('block');
    expect(decide(facts({ invoiceDate: '2026-10-15' }), ctx()).reasons).toContain('PERIOD_LOCKED');
    expect(decide(facts({ buyerOrgnr: '559999-9999' }), ctx()).reasons).toContain('WRONG_BUYER');
    expect(decide(facts({ totalOre: 1000100 }), ctx()).reasons).toContain('SUM_MISMATCH');
  });
  it('strängaste utfallet vinner', () => {
    const d = decide(facts({ bankgiro: '5555-9876', currency: 'EUR' }), ctx());
    expect(d.outcome).toBe('block');
    expect(d.reasons).toEqual(['BANK_DETAILS_CHANGED', 'FOREIGN_CURRENCY']);
  });
  it('tillåter momsavrundning på en krona men inte mer', () => {
    expect(decide(facts({ vatOre: 200100, totalOre: 1000100 }), ctx()).outcome).toBe('auto');
    expect(decide(facts({ vatOre: 200200, totalOre: 1000200 }), ctx()).reasons).toContain('VAT_DEVIATION');
  });
  it('skickar till konsult vid gränser, avvikande belopp, ny leverantör och möjlig dubblett', () => {
    expect(decide(facts({ netOre: 3056000, vatOre: 764000, totalOre: 3820000 }), ctx({ supplierMedianOre: 3000000 })).reasons).toEqual(['OVER_CLIENT_LIMIT']);
    expect(decide(facts(), ctx({ supplierMedianOre: 200000 })).reasons).toEqual(['AMOUNT_ANOMALY']);
    expect(decide(facts(), ctx({ supplier: undefined })).reasons).toContain('UNKNOWN_SUPPLIER');
    expect(decide(facts(), ctx({ duplicate: 'possible' })).outcome).toBe('consultant');
  });
  it('frågar kunden när ett foto är svårläst, men skickar en PDF till konsult', () => {
    const weak = facts().fields.map((x) => (x.name === 'totalOre' ? { ...x, confidence: 0.6 } : x));
    expect(decide(facts({ channel: 'photo', fields: weak }), ctx()).outcome).toBe('ask_customer');
    expect(decide(facts({ channel: 'email', fields: weak }), ctx()).outcome).toBe('consultant');
  });
  it('frågar kunden när uppgifter för momsavdrag saknas', () => {
    expect(decide(facts({ invoiceNo: '' }), ctx()).outcome).toBe('ask_customer');
  });
});

describe('verifikationer', () => {
  it('bygger fakturaverifikationen D 6110, D 2641, K 2440', () => {
    const l = supplierInvoiceLines(facts(), 6110);
    expect(l).toEqual([
      { account: 6110, debitOre: 800000, creditOre: 0 },
      { account: 2641, debitOre: 200000, creditOre: 0 },
      { account: 2440, debitOre: 0, creditOre: 1000000 },
    ]);
    assertBalanced(l);
  });
  it('vänder sidorna för kreditfaktura', () => {
    const l = supplierInvoiceLines({ kind: 'credit_note', netOre: -328000, vatOre: -82000, totalOre: -410000 }, 4010);
    expect(l).toEqual([
      { account: 4010, debitOre: 0, creditOre: 328000 },
      { account: 2641, debitOre: 0, creditOre: 82000 },
      { account: 2440, debitOre: 410000, creditOre: 0 },
    ]);
    assertBalanced(l);
  });
  it('rättelse av fel konto ger D 5410, K 6110', () => {
    const orig = supplierInvoiceLines(facts(), 6110);
    const right = supplierInvoiceLines(facts(), 5410);
    expect(correctionLines(orig, right)).toEqual([
      { account: 6110, debitOre: 0, creditOre: 800000 },
      { account: 5410, debitOre: 800000, creditOre: 0 },
    ]);
  });
  it('vägrar obalanserade verifikationer', () => {
    expect(() => assertBalanced([{ account: 6110, debitOre: 100, creditOre: 0 }, { account: 2440, debitOre: 0, creditOre: 99 }])).toThrow(/balanserar inte/);
  });
});
