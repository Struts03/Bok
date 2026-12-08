import type pg from 'pg';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { buildApp } from '../src/api/server.js';
import type { Db } from '../src/db/pool.js';
import { decide } from '../src/domain/decision.js';
import { receiptLines } from '../src/domain/voucher.js';
import type { LlmExtractor, LlmInvoice } from '../src/extraction/llm.js';
import { TesseractOcr } from '../src/extraction/ocr.js';
import { ExtractionWorker } from '../src/extraction/worker.js';
import { OutboxWorker } from '../src/outbox/worker.js';
import { registerDocument } from '../src/services/invoices.js';
import { approveRuleVersion, createSupplier, proposeRuleVersion } from '../src/services/rules.js';
import type { LocalDocumentStore } from '../src/storage/documents.js';
import { receiptPdf, receiptPng } from './fixtures/pdfs.js';
import { ERIK, facts4711, FakeLedger, IDS, resetDb, SARA, tempStore } from './helpers.js';

let db: Db;
let owner: pg.Client;
let store: LocalDocumentStore;
let ledger: FakeLedger;
let app: ReturnType<typeof buildApp>;
// Testet kör bara textlagret. I drift krävs två metoder (textlager och LLM) för automatik.
let extraction: ExtractionWorker;
const erik = { 'x-user-id': IDS.erik };
const SELLER = { orgnr: '556720-4416', name: 'Hörnets Järn & Färg AB' };

beforeEach(async () => {
  if (db) await db.end();
  if (owner) await owner.end();
  ({ db, owner } = await resetDb());
  store = await tempStore();
  ledger = new FakeLedger();
  extraction = new ExtractionWorker(db, store, () => ledger, { requireTwoMethods: false });
  app = buildApp({ db, store, ledgerFor: () => ledger, stateSecret: 's', devAuth: true, extraction });
});
afterAll(async () => {
  await db?.end();
  await owner?.end();
});

let n = 0;
async function receipt(o: Parameters<typeof receiptPdf>[0] = {}, paidWith?: 'company_card' | 'own_money', ex = extraction) {
  const bytes = await receiptPdf({ receiptNo: String(88213 + n++), ...o });
  const { documentId } = await registerDocument(db, store, IDS.alfa, { filename: 'kvitto.pdf', mime: 'application/pdf', channel: 'upload', bytes, paidWith }, 'test');
  const r = await ex.process(documentId, IDS.alfa);
  if (r.status !== 'invoice') throw new Error(`väntade kvitto, fick ${JSON.stringify(r)}`);
  return r;
}
async function autoRule(account = 5410) {
  const supplierId = await createSupplier(db, ERIK, IDS.alfa, SELLER);
  const { ruleVersionId } = await proposeRuleVersion(db, ERIK, IDS.alfa, supplierId, { account, vatRate: 25, limitOre: 500_000, mode: 'suggest' });
  await approveRuleVersion(db, SARA, IDS.alfa, ruleVersionId, 'auto');
  return supplierId;
}
const outbox = () => new OutboxWorker(db, () => ledger, store, { reconcileGraceMs: 0 }).runOnce();
const intent = async (invoiceId: string) => (await owner.query('SELECT * FROM booking_intents WHERE invoice_id = $1', [invoiceId])).rows[0];

describe('kvitton', () => {
  it('kontering: kostnad och moms mot betalkontot', () => {
    expect(receiptLines({ netOre: 27920, vatOre: 6980, totalOre: 34900 }, 5410, 2893)).toEqual([
      { account: 5410, debitOre: 27920, creditOre: 0 },
      { account: 2641, debitOre: 6980, creditOre: 0 },
      { account: 2893, debitOre: 0, creditOre: 34900 },
    ]);
  });

  it('kvitto med regel bokförs automatiskt som verifikation, betalt som utlägg', async () => {
    await autoRule();
    const r = await receipt({}, 'own_money');
    expect(r).toMatchObject({ outcome: 'auto', reasons: [] });
    const i = await intent(r.invoiceId);
    expect(i.kind).toBe('voucher');
    expect(i.payload.voucher).toMatchObject({ series: 'A', transactionDate: '2026-12-04', description: 'Kvitto Hörnets Järn & Färg AB, utlägg' });
    expect(i.payload.voucher.lines.map((l: { account: number }) => l.account)).toEqual([5410, 2641, 2893]);
    await outbox();
    expect(ledger.vouchers).toHaveLength(1);
    expect(ledger.vouchers[0]!.description).toContain(i.marker);
    const inv = (await owner.query('SELECT status, kind, paid_with FROM invoices WHERE id = $1', [r.invoiceId])).rows[0];
    expect(inv).toEqual({ status: 'booked', kind: 'receipt', paid_with: 'own_money' });
    expect((await owner.query('SELECT doc_type FROM documents WHERE id = (SELECT document_id FROM invoices WHERE id = $1)', [r.invoiceId])).rows[0].doc_type).toBe('receipt');
  });

  it('utan betalsätt används bolagets standard, och bolagets konton och serie styr', async () => {
    await autoRule();
    await app.inject({ method: 'PATCH', url: `/clients/${IDS.alfa}/settings`, headers: erik, payload: { company_card_account: 2891, receipt_series: 'K' } });
    const r = await receipt();
    const i = await intent(r.invoiceId);
    expect(i.payload.voucher.series).toBe('K');
    expect(i.payload.voucher.lines[2]).toEqual({ account: 2891, debitOre: 0, creditOre: 34900 });
  });

  it('kvitto utan regel granskas; konsulten väljer konto och byter betalsätt', async () => {
    const r = await receipt({ receiptNo: null }, 'company_card');
    expect(r.outcome).toBe('consultant');
    expect(r.reasons).toEqual(expect.arrayContaining(['UNKNOWN_SUPPLIER', 'NO_RULE']));
    expect(r.reasons).not.toContain('MISSING_INVOICE_FIELDS');
    const t = (await app.inject({ method: 'GET', url: `/clients/${IDS.alfa}/invoices/${r.invoiceId}`, headers: erik })).json();
    expect(t.invoice).toMatchObject({ kind: 'receipt', invoice_no: '2026-12-04/34900', paid_with: 'company_card' });
    const p = t.proposals.at(-1);
    const ok = await app.inject({ method: 'POST', url: `/clients/${IDS.alfa}/proposals/${p.id}/approve`, headers: erik, payload: { expectedVersion: t.invoice.version, account: 5460, paidWith: 'own_money' } });
    expect(ok.statusCode).toBe(200);
    const i = await intent(r.invoiceId);
    expect(i.kind).toBe('voucher');
    expect(i.approved_by).toBe(IDS.erik);
    expect(i.payload.voucher.lines).toEqual([
      { account: 5460, debitOre: 27920, creditOre: 0 }, { account: 2641, debitOre: 6980, creditOre: 0 }, { account: 2893, debitOre: 0, creditOre: 34900 },
    ]);
  });

  it('samma kvitto två gånger stoppas, även som ny fil', async () => {
    await autoRule();
    const a = await receipt({ receiptNo: '5001' });
    const bytes = await receiptPdf({ receiptNo: '5001', rows: [['Skruv 4x40, 200 st', '149,00'], ['Silikon, vit', '200,00']] });
    const { documentId } = await registerDocument(db, store, IDS.alfa, { filename: 'kvitto-igen.pdf', mime: 'application/pdf', channel: 'upload', bytes }, 'test');
    const b = await extraction.process(documentId, IDS.alfa);
    expect(b).toMatchObject({ status: 'invoice', invoiceId: a.invoiceId, duplicate: true });
  });

  it('med två metoder krävs: bara textlagret räcker inte för automatik', async () => {
    await autoRule();
    const strict = new ExtractionWorker(db, store, () => ledger);
    const r = await receipt({}, undefined, strict);
    expect(r.outcome).toBe('consultant');
    expect(r.reasons).toEqual(['EXTRACTION_UNCERTAIN']);
  });
});

/** En LLM som läst samma kvitto som receiptPdf ritar. */
class ReceiptLlm implements LlmExtractor {
  readonly name = 'llm';
  async extract(): Promise<LlmInvoice> {
    const f = (value: string) => ({ value, quote: value, page: 1 });
    return {
      docType: 'receipt', supplierName: f(SELLER.name), supplierOrgnr: f(SELLER.orgnr), buyerOrgnr: null, invoiceNo: f('88213'), creditForInvoiceNo: null,
      invoiceDate: f('2026-12-04'), dueDate: null, currency: 'SEK', net: f('279,20'), vat: f('69,80'), total: f('349,00'), vatRates: [25], bankgiro: null, ocr: null, notes: null,
    };
  }
}

describe.skipIf(!(await TesseractOcr.available()))('fotade kvitton med OCR', () => {
  async function photo(ex: ExtractionWorker) {
    const bytes = await receiptPng({ receiptNo: '88213' });
    const { documentId } = await registerDocument(db, store, IDS.alfa, { filename: 'IMG_0412.png', mime: 'image/png', channel: 'photo', bytes, paidWith: 'company_card' }, 'test');
    return ex.process(documentId, IDS.alfa);
  }

  it('OCR och LLM eniga: fotot bokförs automatiskt', async () => {
    await autoRule();
    const r = await photo(new ExtractionWorker(db, store, () => ledger, { ocr: new TesseractOcr(), llm: new ReceiptLlm() }));
    expect(r).toMatchObject({ status: 'invoice', outcome: 'auto', reasons: [] });
    if (r.status !== 'invoice') return;
    const i = await intent(r.invoiceId);
    expect(i.payload.voucher.lines.map((l: { account: number }) => l.account)).toEqual([5410, 2641, 1930]);
    expect(i.payload.voucher.transactionDate).toBe('2026-12-04');
    await outbox();
    expect(ledger.vouchers).toHaveLength(1);
  }, 30_000);

  it('bara OCR: granskning, inte automatik', async () => {
    await autoRule();
    const r = await photo(new ExtractionWorker(db, store, () => ledger, { ocr: new TesseractOcr() }));
    expect(r).toMatchObject({ status: 'invoice', outcome: 'consultant', reasons: ['EXTRACTION_UNCERTAIN'] });
  }, 30_000);
});

describe('beslut för kvitton och foton', () => {
  const ctx = { client: { orgnr: '559100-1001', autoLimitOre: 2_500_000 }, supplier: { bankgiro: null }, rule: { id: 'r', version: 1, account: 5410, vatRate: 25, mode: 'auto' as const }, duplicate: 'none' as const, minFieldConfidence: 0.9 };
  const fields = (conf: number) => ['supplierOrgnr', 'invoiceDate', 'netOre', 'vatOre', 'totalOre'].map((name) => ({ name, hasSource: true, confidence: conf, methodsAgree: true }));
  const rc = (o = {}) => facts4711({ kind: 'receipt', invoiceNo: '2026-12-04/1000000', buyerOrgnr: undefined, bankgiro: undefined, fields: fields(0.97), ...o });

  it('ett kvitto behöver inget nummer, ingen köpare och inget bankgiro', () => {
    expect(decide(rc(), ctx)).toMatchObject({ outcome: 'auto', reasons: [] });
  });
  it('ett foto som bara en metod läst går till granskning, inte till kunden', () => {
    expect(decide(rc({ channel: 'photo', fields: fields(0.85) }), ctx)).toMatchObject({ outcome: 'consultant', reasons: ['EXTRACTION_UNCERTAIN'] });
    expect(decide(rc({ channel: 'photo', fields: fields(0.6) }), ctx).outcome).toBe('ask_customer');
  });
  it('representation och returer bokförs aldrig automatiskt', () => {
    expect(decide(rc(), { ...ctx, rule: { ...ctx.rule, account: 6071 } }).reasons).toContain('REPRESENTATION');
    expect(decide(rc({ netOre: -800000, vatOre: -200000, totalOre: -1000000 }), ctx).reasons).toContain('RECEIPT_NEGATIVE');
  });
});

describe('ensamläge', () => {
  async function proposeOwn(limitOre: number | null = 500_000) {
    const supplierId = await createSupplier(db, ERIK, IDS.alfa, SELLER);
    const { ruleVersionId } = await proposeRuleVersion(db, ERIK, IDS.alfa, supplierId, { account: 5410, vatRate: 25, limitOre, mode: 'suggest' });
    return { supplierId, ruleVersionId };
  }
  const approveAs = (id: string) => app.inject({ method: 'POST', url: `/clients/${IDS.alfa}/rule-versions/${id}/approve`, headers: erik, payload: { mode: 'auto' } });

  it('utan ensamläge gäller fyraögon', async () => {
    const { ruleVersionId } = await proposeOwn();
    const r = await approveAs(ruleVersionId);
    expect(r.statusCode).toBe(422);
    expect(r.json().error).toMatch(/kollega/);
  });

  it('i ensamläge krävs beloppsgräns och tre bokförda underlag på regelns konto', async () => {
    await app.inject({ method: 'PATCH', url: `/clients/${IDS.alfa}/settings`, headers: erik, payload: { solo_mode: true } });
    const noLimit = await proposeOwn(null);
    expect((await approveAs(noLimit.ruleVersionId)).json().error).toMatch(/beloppsgräns/);
    const { ruleVersionId: v2 } = await proposeRuleVersion(db, ERIK, IDS.alfa, noLimit.supplierId, { account: 5410, vatRate: 25, limitOre: 500_000, mode: 'suggest' });
    expect((await approveAs(v2)).json().error).toMatch(/Nu finns 0/);

    // Tre kvitton godkänns för hand på konto 5410 och bokförs.
    for (let i = 0; i < 3; i++) {
      const r = await receipt();
      const t = (await app.inject({ method: 'GET', url: `/clients/${IDS.alfa}/invoices/${r.invoiceId}`, headers: erik })).json();
      expect((await app.inject({ method: 'POST', url: `/clients/${IDS.alfa}/proposals/${t.proposals.at(-1).id}/approve`, headers: erik, payload: { expectedVersion: t.invoice.version, account: 5410 } })).statusCode).toBe(200);
    }
    await outbox();
    const s = (await app.inject({ method: 'GET', url: `/clients/${IDS.alfa}/suppliers`, headers: erik })).json();
    expect(s).toMatchObject({ soloMode: true, soloMinHistory: 3 });
    expect(s.items[0].history).toBe(3);

    expect((await approveAs(v2)).statusCode).toBe(200);
    const v = (await owner.query('SELECT approved_by, self_approved, mode FROM rule_versions WHERE id = $1', [v2])).rows[0];
    expect(v).toEqual({ approved_by: IDS.erik, self_approved: true, mode: 'auto' });
    // Nästa kvitto går automatiskt. Annat belopp, annars är det en möjlig dubblett.
    expect((await receipt({ rows: [['Täckfärg 3 l', '500,00']], total: '500,00', vat: '100,00', net: '400,00' })).outcome).toBe('auto');
  });

  it('databasen släpper inte igenom eget godkännande utan markering', async () => {
    const { ruleVersionId } = await proposeOwn();
    await expect(owner.query("UPDATE rule_versions SET approved_by = proposed_by, approved_at = now(), mode = 'auto' WHERE id = $1", [ruleVersionId])).rejects.toThrow(/four_eyes/);
  });

  it('inställningar: bara kända fält, och ändringen loggas', async () => {
    expect((await app.inject({ method: 'PATCH', url: `/clients/${IDS.alfa}/settings`, headers: erik, payload: { orgnr: '1' } })).statusCode).toBe(400);
    expect((await app.inject({ method: 'PATCH', url: `/clients/${IDS.alfa}/settings`, headers: erik, payload: { receipt_series: 'kv' } })).statusCode).toBe(400);
    const r = await app.inject({ method: 'PATCH', url: `/clients/${IDS.alfa}/settings`, headers: erik, payload: { receipt_paid_with_default: 'own_money' } });
    expect(r.json()).toMatchObject({ receipt_paid_with_default: 'own_money', company_card_account: 1930, own_money_account: 2893, solo_mode: false });
    const log = (await owner.query("SELECT data FROM audit_events WHERE action = 'settings_changed'")).rows[0].data;
    expect(log).toEqual({ before: { receipt_paid_with_default: 'company_card' }, after: { receipt_paid_with_default: 'own_money' } });
    expect((await app.inject({ method: 'PATCH', url: `/clients/${IDS.beta}/settings`, headers: { 'x-user-id': IDS.sara }, payload: { solo_mode: true } })).statusCode).toBe(403);
  });
});
