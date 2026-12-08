import type pg from 'pg';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { buildApp } from '../src/api/server.js';
import { withClients, type Db } from '../src/db/pool.js';
import { llmToMethodResult, LlmRefused, type LlmExtractor, type LlmInput, type LlmInvoice } from '../src/extraction/llm.js';
import { extractDocument } from '../src/extraction/pipeline.js';
import { reconcile } from '../src/extraction/reconcile.js';
import { parseWithRules } from '../src/extraction/rules.js';
import { luhnOk, normOrgnr, parseAmount, parseDate } from '../src/extraction/swedish.js';
import { locate, readTextLayer } from '../src/extraction/textlayer.js';
import { ExtractionWorker } from '../src/extraction/worker.js';
import { OutboxWorker } from '../src/outbox/worker.js';
import { approveRuleVersion, createSupplier, proposeRuleVersion } from '../src/services/rules.js';
import type { FieldSource } from '../src/services/invoices.js';
import type { LocalDocumentStore } from '../src/storage/documents.js';
import { invoicePdf, scannedPdf, SPEC_4711, type InvoiceSpec } from './fixtures/pdfs.js';
import { ERIK, FakeLedger, IDS, resetDb, SARA, tempStore } from './helpers.js';

const CLIENT = '559100-1001';

/** Vad en korrekt LLM skulle svara för en syntetisk faktura. Citaten finns ordagrant i PDF:en. */
function llmAnswer(o: InvoiceSpec = {}, patch: Partial<LlmInvoice> = {}): LlmInvoice {
  const s = { ...SPEC_4711, ...o };
  const f = (value: string, quote = value) => ({ value, quote, page: 1 });
  return {
    docType: /KREDIT/.test(s.title) ? 'credit_note' : 'supplier_invoice',
    supplierName: f(s.seller), supplierOrgnr: f(s.sellerOrgnr, `Org.nr ${s.sellerOrgnr}`), buyerOrgnr: f(s.buyerOrgnr),
    invoiceNo: f(s.invoiceNo), creditForInvoiceNo: o.creditFor ? f(o.creditFor) : null, invoiceDate: f(s.invoiceDate), dueDate: f(s.dueDate),
    currency: 'SEK', net: f(s.net), vat: f(s.vat[0]![1]), total: f(s.total, `${s.total} kr`), vatRates: [25],
    bankgiro: f(s.bankgiro), ocr: f(s.ocr), notes: null,
    ...patch,
  };
}

class FakeLlm implements LlmExtractor {
  readonly name = 'llm';
  calls: LlmInput[] = [];
  failWith: Error | null = null;
  constructor(public answer: LlmInvoice = llmAnswer()) {}
  async extract(input: LlmInput) {
    this.calls.push(input);
    if (this.failWith) throw this.failWith;
    return this.answer;
  }
}

const byName = (sources: FieldSource[], name: string) => sources.filter((s) => s.name === name);

describe('svenska format', () => {
  it('kontrollsiffror, org.nr, datum och belopp', () => {
    expect(luhnOk('5566778899')).toBe(true);
    expect(luhnOk('5566778898')).toBe(false);
    expect(normOrgnr('SE556677889901')).toBe('556677-8899');
    expect(normOrgnr('16 556677-8899')).toBe('556677-8899');
    expect(parseDate('Fakturadatum 2026-11-03')).toBe('2026-11-03');
    expect(parseDate('3.11.2026')).toBe('2026-11-03');
    expect(parseDate('3 november 2026')).toBe('2026-11-03');
    expect(parseDate('2026-02-30')).toBeNull();
    expect(parseAmount('12 500,00 kr')).toBe(1250000);
    expect(parseAmount('1.234,56')).toBe(123456);
    expect(parseAmount('-4 100,00')).toBe(-410000);
    expect(parseAmount('500 kr')).toBe(50000);
    expect(parseAmount('Moms 25 %')).toBeNull();
  });
});

describe('textlager och regler', () => {
  it('läser alla fält ur en vanlig faktura, med plats i dokumentet', async () => {
    const layer = await readTextLayer(await invoicePdf());
    const r = parseWithRules(layer, { clientOrgnr: CLIENT });
    expect(r.docType).toBe('supplier_invoice');
    const v = Object.fromEntries(Object.entries(r.fields).map(([k, c]) => [k, c!.value]));
    expect(v).toMatchObject({
      invoiceNo: '4711', invoiceDate: '2026-11-03', dueDate: '2026-12-03', netOre: '800000', vatOre: '200000', totalOre: '1000000',
      vatRates: '25', supplierOrgnr: '556677-8899', buyerOrgnr: CLIENT, bankgiro: '5555-1238', ocr: '47110012',
      supplierName: 'Nordisk Kontorsservice AB', currency: 'SEK',
    });
    // Beloppet att betala står i högerspalten, nära sidans mitt räknat uppifrån.
    const total = r.fields.totalOre!;
    expect(total.page).toBe(1);
    expect(total.bbox![0]).toBeGreaterThan(460);
    expect(total.bbox![1]).toBeGreaterThan(200);
    expect(total.bbox![3]).toBeLessThan(400);
    // "Vid påminnelse tillkommer avgift" i villkoren gör den inte till en påminnelse.
    expect(r.notes).toEqual([]);
  });

  it('läser värden som står under etiketten', async () => {
    const r = parseWithRules(await readTextLayer(await invoicePdf({ stacked: true })), { clientOrgnr: CLIENT });
    expect(r.fields.invoiceNo?.value).toBe('4711');
    expect(r.fields.invoiceDate?.value).toBe('2026-11-03');
    expect(r.fields.dueDate?.value).toBe('2026-12-03');
  });

  it('flera momssatser summeras och märks', async () => {
    const r = parseWithRules(await readTextLayer(await invoicePdf({ vat: [['Moms 25 %', '1 500,00'], ['Moms 12 %', '600,00']] })));
    expect(r.fields.vatOre?.value).toBe('210000');
    expect(r.fields.vatRates?.value).toBe('25,12');
    expect(r.fields.vatOre!.confidence).toBeLessThan(0.9);
  });

  it('fel kontrollsiffra i bankgiro sänker säkerheten', async () => {
    const r = parseWithRules(await readTextLayer(await invoicePdf({ bankgiro: '5555-1234' })));
    expect(r.fields.bankgiro?.confidence).toBe(0.5);
    expect(r.notes.join()).toMatch(/kontrollsiffra/);
  });

  it('citat hittas i textlagret oavsett blanksteg', async () => {
    const layer = await readTextLayer(await invoicePdf());
    expect(locate(layer, '10 000,00kr')).toMatchObject({ page: 1 });
    expect(locate(layer, '99 999,00')).toBeNull();
  });
});

describe('avstämning mellan metoderna', () => {
  it('bara textlagret räcker inte för automatik: fälten får högst 0,85', async () => {
    const r = await extractDocument({ mime: 'application/pdf', bytes: await invoicePdf() }, { clientOrgnr: CLIENT });
    expect(r.kind).toBe('invoice');
    expect(r.methods).toEqual(['textlager']);
    expect(Math.max(...byName(r.sources, 'totalOre').map((s) => s.confidence))).toBe(0.85);
  });

  it('två metoder som är överens ger full säkerhet och källa för båda', async () => {
    const llm = new FakeLlm();
    const r = await extractDocument({ mime: 'application/pdf', bytes: await invoicePdf() }, { clientOrgnr: CLIENT, llm });
    if (r.kind !== 'invoice') throw new Error(r.reason);
    expect(r.facts).toMatchObject({ kind: 'invoice', supplierOrgnr: '556677-8899', invoiceNo: '4711', netOre: 800000, vatOre: 200000, totalOre: 1000000, vatRates: [25] });
    const total = byName(r.sources, 'totalOre');
    expect(total.map((s) => s.method).sort()).toEqual(['llm', 'textlager']);
    expect(total.every((s) => s.bbox && s.confidence >= 0.95 && s.value === '1000000')).toBe(true);
    // LLM-steget fick både filen och textlagret, och vem klienten är.
    expect(llm.calls[0]!.text).toContain('[s1] Att betala   10 000,00 kr');
    expect(llm.calls[0]!.clientOrgnr).toBe(CLIENT);
  });

  it('oenighet om ett belopp syns i källorna och i noteringarna', async () => {
    const llm = new FakeLlm(llmAnswer({}, { total: { value: '1 000,00', quote: '1 000,00', page: 1 } }));
    const r = await extractDocument({ mime: 'application/pdf', bytes: await invoicePdf() }, { clientOrgnr: CLIENT, llm });
    if (r.kind !== 'invoice') throw new Error(r.reason);
    expect(new Set(byName(r.sources, 'totalOre').map((s) => s.value))).toEqual(new Set(['1000000', '100000']));
    expect(r.facts.totalOre).toBe(1000000); // värdet med säker källa i dokumentet vinner
    expect(r.notes.join()).toMatch(/oense om totalOre/);
  });

  it('ett citat som inte finns i dokumentet ger ingen källa', () => {
    const out = llmAnswer({}, { invoiceNo: { value: '4712', quote: 'Fakturanummer: 4712', page: 1 } });
    const r = llmToMethodResult(out, null);
    expect(r.fields.invoiceNo).toMatchObject({ value: '4712', confidence: 0.6 });
    expect(r.fields.invoiceNo!.bbox).toBeUndefined();
  });

  it('kreditfaktura får negativa belopp från båda metoderna', async () => {
    const spec = { title: 'KREDITFAKTURA', creditFor: '4711', invoiceNo: 'K-88' };
    const r = await extractDocument({ mime: 'application/pdf', bytes: await invoicePdf(spec) }, { clientOrgnr: CLIENT, llm: new FakeLlm(llmAnswer(spec)) });
    if (r.kind !== 'invoice') throw new Error(r.reason);
    expect(r.facts).toMatchObject({ kind: 'credit_note', invoiceNo: 'K-88', creditForInvoiceNo: '4711', netOre: -800000, vatOre: -200000, totalOre: -1000000 });
    expect(new Set(byName(r.sources, 'totalOre').map((s) => s.value))).toEqual(new Set(['-1000000']));
  });

  it('påminnelse, kundfaktura och oenig dokumenttyp går till en människa', async () => {
    const rem = await extractDocument({ mime: 'application/pdf', bytes: await invoicePdf({ title: 'PÅMINNELSE' }) }, { clientOrgnr: CLIENT });
    expect(rem).toMatchObject({ kind: 'needs_human', docType: 'reminder' });

    const own = await extractDocument({ mime: 'application/pdf', bytes: await invoicePdf({ sellerOrgnr: CLIENT, buyerOrgnr: '556677-8899' }) }, { clientOrgnr: CLIENT });
    expect(own).toMatchObject({ kind: 'needs_human', docType: 'customer_invoice' });

    const odd = await extractDocument({ mime: 'application/pdf', bytes: await invoicePdf() }, { clientOrgnr: CLIENT, llm: new FakeLlm(llmAnswer({}, { docType: 'receipt' })) });
    expect(odd).toMatchObject({ kind: 'needs_human', docType: null });
    expect((odd as { reason: string }).reason).toMatch(/oense om dokumenttyp/);
  });

  it('netto som inte står tryckt räknas fram men får ingen källa', () => {
    const rules = { method: 'textlager', docType: 'supplier_invoice' as const, notes: [], fields: {
      supplierOrgnr: { value: '556677-8899', confidence: 0.97, bbox: [0, 0, 1, 1] as [number, number, number, number] },
      invoiceNo: { value: '1', confidence: 0.97 }, invoiceDate: { value: '2026-11-03', confidence: 0.97 },
      totalOre: { value: '12500', confidence: 0.97 }, vatOre: { value: '2500', confidence: 0.97 },
    } };
    const r = reconcile([rules]);
    if (r.kind !== 'invoice') throw new Error(r.reason);
    expect(r.facts).toMatchObject({ netOre: 10000, vatRates: [25] });
    expect(byName(r.sources, 'netOre')).toEqual([{ name: 'netOre', value: '10000', method: 'beräknad', confidence: 0.85 }]);
  });

  it('inskannad PDF: utan LLM till en människa, med LLM utan källor', async () => {
    const bytes = await scannedPdf();
    const a = await extractDocument({ mime: 'application/pdf', bytes }, { clientOrgnr: CLIENT });
    expect(a).toMatchObject({ kind: 'needs_human', docType: 'unreadable' });

    const llm = new FakeLlm();
    const b = await extractDocument({ mime: 'application/pdf', bytes }, { clientOrgnr: CLIENT, llm });
    expect(b.kind).toBe('invoice');
    expect(llm.calls[0]!.text).toBeUndefined();
    expect(b.sources.every((s) => !s.bbox && s.confidence <= 0.85)).toBe(true);
  });

  it('en trasig fil går till en människa', async () => {
    const r = await extractDocument({ mime: 'application/pdf', bytes: Buffer.from('%PDF-1.4 inte en riktig pdf') }, { clientOrgnr: CLIENT, llm: new FakeLlm() });
    expect(r).toMatchObject({ kind: 'needs_human', docType: 'unreadable' });
  });
});

describe('tolkningen i hela flödet', () => {
  let db: Db;
  let owner: pg.Client;
  let store: LocalDocumentStore;
  let ledger: FakeLedger;

  async function resetAll() {
    if (db) await db.end();
    if (owner) await owner.end();
    ({ db, owner } = await resetDb());
    store = await tempStore();
    ledger = new FakeLedger();
  }
  beforeEach(resetAll);
  afterAll(async () => {
    await db?.end();
    await owner?.end();
  });

  async function autoRule() {
    const supplierId = await createSupplier(db, ERIK, IDS.alfa, { orgnr: '556677-8899', name: 'Nordisk Kontorsservice AB', bankgiro: '5555-1238' });
    const { ruleVersionId } = await proposeRuleVersion(db, ERIK, IDS.alfa, supplierId, { account: 6110, vatRate: 25, mode: 'suggest' });
    await approveRuleVersion(db, SARA, IDS.alfa, ruleVersionId, 'auto');
  }
  const as = (id: string) => ({ 'x-user-id': id });
  const upload = async (app: ReturnType<typeof buildApp>, bytes: Buffer, q = '') =>
    app.inject({ method: 'POST', url: `/clients/${IDS.alfa}/documents${q}`, headers: as(IDS.erik), payload: { filename: 'faktura.pdf', mime: 'application/pdf', channel: 'email', contentBase64: bytes.toString('base64') } });

  it('svarta hålet: PDF in, bokförd i Fortnox ut, utan att någon rör den', async () => {
    await autoRule();
    const extraction = new ExtractionWorker(db, store, () => ledger, { llm: new FakeLlm() });
    const app = buildApp({ devAuth: true, db, store, ledgerFor: () => ledger, stateSecret: 's', extraction });
    const r = await upload(app, await invoicePdf(), '?extract=now');
    expect(r.statusCode).toBe(201);
    expect(r.json().extraction).toMatchObject({ status: 'invoice', outcome: 'auto', reasons: [] });

    await new OutboxWorker(db, () => ledger, store, { reconcileGraceMs: 0 }).runOnce();
    expect(ledger.invoices).toHaveLength(1);
    expect(ledger.invoices[0]).toMatchObject({ invoiceNo: '4711', totalOre: 1000000, booked: true });

    const trace = (await app.inject({ method: 'GET', url: `/clients/${IDS.alfa}/invoices/${r.json().extraction.invoiceId}`, headers: as(IDS.erik) })).json();
    expect(trace.invoice.status).toBe('booked');
    const total = trace.fields.filter((f: { name: string }) => f.name === 'totalOre');
    expect(total).toHaveLength(2);
    expect(total[0].bbox).toHaveLength(4);
    const file = await app.inject({ method: 'GET', url: `/clients/${IDS.alfa}/documents/${r.json().documentId}/file`, headers: as(IDS.erik) });
    expect(file.headers['content-type']).toBe('application/pdf');
    expect(file.rawPayload.subarray(0, 5).toString()).toBe('%PDF-');
  });

  it('utan regel fyller Claudes kontoförslag i konteringen, och ett klick bokför', async () => {
    const llm = new FakeLlm({ ...llmAnswer(), account: { account: 6540, name: 'IT-tjänster', reason: 'Månadsavgift för drift.', certainty: 'high' } });
    await owner.query(`INSERT INTO ledger_history (client_id, source, external_id, kind, supplier_name, doc_date, currency, total_ore, vat_ore, account, vat_rate)
      VALUES ('${IDS.alfa}', 'fortnox', 'V1', 'voucher', 'Kortköp MOLNET', '2026-05-01', 'SEK', 12500, 2500, 6540, 25)`);
    const extraction = new ExtractionWorker(db, store, () => ledger, { llm });
    const app = buildApp({ devAuth: true, db, store, ledgerFor: () => ledger, stateSecret: 's', extraction });
    const r = await upload(app, await invoicePdf(), '?extract=now');
    expect(r.json().extraction.outcome).toBe('consultant');
    expect(r.json().extraction.reasons).toContain('NO_RULE');
    expect(llm.calls[0]!.knownAccounts).toEqual([{ account: 6540, count: 1, example: 'Kortköp MOLNET' }]);

    const t = (await app.inject({ method: 'GET', url: `/clients/${IDS.alfa}/invoices/${r.json().extraction.invoiceId}`, headers: as(IDS.erik) })).json();
    expect(t.invoice.account_suggestion).toMatchObject({ account: 6540, certainty: 'high' });
    expect(t.proposals.at(-1).lines[0]).toMatchObject({ account: 6540 });
    // Som granskningsvyn gör: leverantören läggs upp, beslutet körs igen och förslaget godkänns.
    const invId = r.json().extraction.invoiceId;
    await app.inject({ method: 'POST', url: `/clients/${IDS.alfa}/suppliers`, headers: as(IDS.erik), payload: { name: t.invoice.supplier_name, orgnr: t.invoice.supplier_orgnr, bankgiro: t.invoice.bankgiro } });
    await app.inject({ method: 'POST', url: `/clients/${IDS.alfa}/invoices/${invId}/redecide`, headers: as(IDS.erik) });
    const t2 = (await app.inject({ method: 'GET', url: `/clients/${IDS.alfa}/invoices/${invId}`, headers: as(IDS.erik) })).json();
    const p = t2.proposals.at(-1);
    expect(p.lines[0]).toMatchObject({ account: 6540 });
    const ok = await app.inject({ method: 'POST', url: `/clients/${IDS.alfa}/proposals/${p.id}/approve`, headers: as(IDS.erik), payload: { expectedVersion: t2.invoice.version } });
    expect(ok.statusCode).toBe(200);
    await new OutboxWorker(db, () => ledger, store, { reconcileGraceMs: 0 }).runOnce();
    expect(ledger.invoices[0]).toMatchObject({ booked: true });
  });

  it('ett osäkert eller orimligt kontoförslag fylls inte i', async () => {
    for (const account of [{ account: 6072, name: 'Representation', reason: 'Middag.', certainty: 'low' as const }, { account: 1930, name: 'Bank', reason: 'x', certainty: 'high' as const }]) {
      await resetAll();
      const extraction = new ExtractionWorker(db, store, () => ledger, { llm: new FakeLlm({ ...llmAnswer(), account }) });
      const app = buildApp({ devAuth: true, db, store, ledgerFor: () => ledger, stateSecret: 's', extraction });
      const r = await upload(app, await invoicePdf(), '?extract=now');
      const t = (await app.inject({ method: 'GET', url: `/clients/${IDS.alfa}/invoices/${r.json().extraction.invoiceId}`, headers: as(IDS.erik) })).json();
      expect(t.proposals.at(-1).lines).toEqual([]);
      expect(t.invoice.account_suggestion?.account ?? null).toBe(account.certainty === 'low' ? 6072 : null);
    }
  });

  it('utan LLM går fakturan till granskning, aldrig automatiskt', async () => {
    await autoRule();
    const extraction = new ExtractionWorker(db, store, () => ledger);
    const app = buildApp({ devAuth: true, db, store, ledgerFor: () => ledger, stateSecret: 's', extraction });
    await upload(app, await invoicePdf());
    const [res] = await extraction.runOnce();
    expect(res).toMatchObject({ status: 'invoice', outcome: 'consultant', reasons: ['EXTRACTION_UNCERTAIN'] });
    const q = (await app.inject({ method: 'GET', url: '/queue', headers: as(IDS.erik) })).json();
    expect(q.items[0]).toMatchObject({ invoice_no: '4711', reasons: ['EXTRACTION_UNCERTAIN'] });
  });

  it('inskannad PDF hamnar i kön som underlag, och kan tolkas om', async () => {
    const extraction = new ExtractionWorker(db, store, () => ledger);
    const app = buildApp({ devAuth: true, db, store, ledgerFor: () => ledger, stateSecret: 's', extraction });
    const up = await upload(app, await scannedPdf());
    await extraction.runOnce();
    const q = (await app.inject({ method: 'GET', url: '/queue', headers: as(IDS.erik) })).json();
    expect(q.documents).toHaveLength(1);
    expect(q.documents[0]).toMatchObject({ extraction_status: 'needs_human', doc_type: 'unreadable' });
    expect(q.documents[0].extraction_note).toMatch(/Inskannad/);
    // Körs inte två gånger av sig själv.
    expect(await extraction.runOnce()).toEqual([]);
    // Tolka om, nu med LLM: fakturan skapas men får inga källor och går till granskning.
    const withLlm = new ExtractionWorker(db, store, () => ledger, { llm: new FakeLlm() });
    const app2 = buildApp({ devAuth: true, db, store, ledgerFor: () => ledger, stateSecret: 's', extraction: withLlm });
    const re = await app2.inject({ method: 'POST', url: `/clients/${IDS.alfa}/documents/${up.json().documentId}/extract`, headers: as(IDS.erik) });
    expect(re.json()).toMatchObject({ status: 'invoice', outcome: 'consultant' });
    expect(re.json().reasons).toContain('EXTRACTION_UNCERTAIN');
  });

  it('tillfälligt fel i LLM-steget ger nya försök, sedan misslyckat', async () => {
    const llm = new FakeLlm();
    llm.failWith = new Error('529 overloaded');
    const extraction = new ExtractionWorker(db, store, () => ledger, { llm, retryDelayMs: 0, maxAttempts: 2 });
    const app = buildApp({ devAuth: true, db, store, ledgerFor: () => ledger, stateSecret: 's', extraction });
    await upload(app, await invoicePdf());
    expect(await extraction.runOnce()).toMatchObject([{ status: 'retry' }]);
    expect(await extraction.runOnce()).toMatchObject([{ status: 'failed' }]);
    const doc = await withClients(db, [IDS.alfa], async (tx) => (await tx.query('SELECT extraction_status, extraction_attempts, extraction_note FROM documents')).rows[0]);
    expect(doc).toEqual({ extraction_status: 'failed', extraction_attempts: 2, extraction_note: '529 overloaded' });
  });

  it('avböjt LLM-svar är inget fel: textlagret används och fakturan granskas', async () => {
    const llm = new FakeLlm();
    llm.failWith = new LlmRefused('Modellen avböjde (cyber)');
    const extraction = new ExtractionWorker(db, store, () => ledger, { llm });
    const app = buildApp({ devAuth: true, db, store, ledgerFor: () => ledger, stateSecret: 's', extraction });
    await upload(app, await invoicePdf());
    expect(await extraction.runOnce()).toMatchObject([{ status: 'invoice', outcome: 'consultant' }]);
  });

  it('samma faktura i en ny fil blir ingen ny faktura', async () => {
    const extraction = new ExtractionWorker(db, store, () => ledger, { llm: new FakeLlm() });
    const app = buildApp({ devAuth: true, db, store, ledgerFor: () => ledger, stateSecret: 's', extraction });
    const a = await upload(app, await invoicePdf(), '?extract=now');
    const b = await upload(app, await invoicePdf({ extra: ['Kopia'] }), '?extract=now');
    expect(b.json().documentId).not.toBe(a.json().documentId);
    expect(b.json().extraction).toMatchObject({ status: 'invoice', duplicate: true, invoiceId: a.json().extraction.invoiceId });
    const doc = (await app.inject({ method: 'GET', url: `/clients/${IDS.alfa}/documents/${b.json().documentId}`, headers: as(IDS.erik) })).json();
    expect(doc).toMatchObject({ extraction_status: 'done', extraction_note: 'Samma faktura finns redan' });
  });

  it('fel vid beslutet: nästa försök beslutar samma faktura i stället för att kalla den dubblett', async () => {
    await autoRule();
    const flaky = Object.create(ledger) as FakeLedger;
    let fail = true;
    flaky.lockedThrough = async () => { if (fail) { fail = false; throw new Error('Fortnox svarar inte'); } return null; };
    const extraction = new ExtractionWorker(db, store, () => flaky, { llm: new FakeLlm(), retryDelayMs: 0 });
    const app = buildApp({ devAuth: true, db, store, ledgerFor: () => flaky, stateSecret: 's', extraction });
    await upload(app, await invoicePdf());
    expect(await extraction.runOnce()).toMatchObject([{ status: 'retry', error: 'Fortnox svarar inte' }]);
    expect(await extraction.runOnce()).toMatchObject([{ status: 'invoice', duplicate: false, outcome: 'auto' }]);
  });
});

describe('Anthropic-anropet', () => {
  it('skickar PDF, textlager och schema, och hanterar avböjt svar', async () => {
    const { AnthropicExtractor } = await import('../src/extraction/llm.js');
    const calls: any[] = [];
    let reply: any = { stop_reason: 'end_turn', parsed_output: llmAnswer() };
    const client = { beta: { messages: { parse: async (p: unknown) => { calls.push(p); return reply; } } } };
    const x = new AnthropicExtractor({ client: client as never });
    const out = await x.extract({ file: { mime: 'application/pdf', bytes: Buffer.from('%PDF-x') }, text: '[s1] Att betala 10 000,00 kr', clientName: 'Klient Alfa AB', clientOrgnr: CLIENT });
    expect(out.invoiceNo?.value).toBe('4711');
    const p = calls[0];
    expect(p).toMatchObject({ model: 'claude-opus-5-5', betas: ['server-side-fallback-2026-07-01'], fallbacks: 'default' });
    expect(p.messages[0].content[0]).toMatchObject({ type: 'document', source: { media_type: 'application/pdf' } });
    expect(p.messages[0].content[1].text).toContain('559100-1001');
    expect(p.output_config.format.type).toBe('json_schema');
    expect(JSON.stringify(p.output_config.format.schema)).toContain('supplierOrgnr');
    expect(p.thinking).toBeUndefined(); // Opus 5.5 tänker alltid; djupet styrs med effort

    reply = { stop_reason: 'refusal', stop_details: { category: 'cyber' } };
    await expect(x.extract({ text: 'x' })).rejects.toBeInstanceOf(LlmRefused);
  });
});
