import type pg from 'pg';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { withClients, type Db } from '../src/db/pool.js';
import { OutboxWorker } from '../src/outbox/worker.js';
import { approve, ConflictError, confirmBankDetails, NotAllowedError, propose, registerDocument, registerInvoice } from '../src/services/invoices.js';
import { approveRuleVersion, createSupplier, proposeRuleVersion } from '../src/services/rules.js';
import type { LocalDocumentStore } from '../src/storage/documents.js';
import { ERIK, facts4711, FakeLedger, IDS, resetDb, SARA, sources4711, tempStore } from './helpers.js';

let db: Db;
let owner: pg.Client;
let store: LocalDocumentStore;
let ledger: FakeLedger;
let worker: OutboxWorker;
const pdf = (s = 'faktura 4711') => Buffer.from(`%PDF-1.4 syntetisk ${s}`);

beforeEach(async () => {
  if (db) await db.end();
  if (owner) await owner.end();
  ({ db, owner } = await resetDb());
  store = await tempStore();
  ledger = new FakeLedger();
  worker = new OutboxWorker(db, () => ledger, store, { reconcileGraceMs: 0, actor: 'test' });
});
afterAll(async () => {
  await db?.end();
  await owner?.end();
});

/** Leverantör med en godkänd regel i läge auto (Erik föreslår, Sara godkänner). */
async function setupAutoRule(mode: 'auto' | 'suggest' = 'auto') {
  const supplierId = await createSupplier(db, ERIK, IDS.alfa, { orgnr: '556000-0001', name: 'Nordisk Kontorsservice AB', bankgiro: '5555-1234' });
  const { ruleVersionId } = await proposeRuleVersion(db, ERIK, IDS.alfa, supplierId, { account: 6110, vatRate: 25, mode: 'suggest' });
  if (mode === 'auto') await approveRuleVersion(db, SARA, IDS.alfa, ruleVersionId, 'auto');
  return supplierId;
}

async function ingest(f = facts4711(), file = pdf()) {
  const { documentId } = await registerDocument(db, store, IDS.alfa, { filename: `faktura_${f.invoiceNo}.pdf`, mime: 'application/pdf', channel: 'email', bytes: file }, 'test');
  const { invoiceId } = await registerInvoice(db, IDS.alfa, documentId, f, sources4711(f), 'test');
  return { documentId, invoiceId, ...(await propose(db, ledger, IDS.alfa, invoiceId, 'test')) };
}

const intent = async (invoiceId: string) => (await owner.query('SELECT * FROM booking_intents WHERE invoice_id = $1', [invoiceId])).rows[0];
const invoice = async (id: string) => (await owner.query('SELECT status, version FROM invoices WHERE id = $1', [id])).rows[0];

describe('hela flödet', () => {
  it('bokför fakturan automatiskt, bifogar PDF:en och loggar varje steg', async () => {
    await setupAutoRule();
    const r = await ingest();
    expect(r.decision.outcome).toBe('auto');
    await worker.runOnce();
    expect(ledger.invoices).toHaveLength(1);
    expect(ledger.invoices[0]).toMatchObject({ invoiceNo: '4711', booked: true, files: ['faktura_4711.pdf'] });
    expect((await intent(r.invoiceId)).state).toBe('booked');
    expect((await invoice(r.invoiceId)).status).toBe('booked');
    const log = (await owner.query('SELECT action FROM audit_events WHERE client_id = $1 ORDER BY id', [IDS.alfa])).rows.map((x) => x.action);
    expect(log).toEqual(expect.arrayContaining(['received', 'extracted', 'decision:auto', 'planned', 'planned->sending', 'sending->created', 'created->booked']));
  });

  it('samma fil två gånger ger samma dokument, samma faktura i ny fil blir dubblett', async () => {
    await setupAutoRule();
    const a = await registerDocument(db, store, IDS.alfa, { filename: 'a.pdf', mime: 'application/pdf', channel: 'email', bytes: pdf() }, 'test');
    const b = await registerDocument(db, store, IDS.alfa, { filename: 'a-igen.pdf', mime: 'application/pdf', channel: 'upload', bytes: pdf() }, 'test');
    expect(b).toEqual({ documentId: a.documentId, duplicate: true });
    await registerInvoice(db, IDS.alfa, a.documentId, facts4711(), sources4711(), 'test');
    const c = await registerDocument(db, store, IDS.alfa, { filename: 'skannad.pdf', mime: 'application/pdf', channel: 'upload', bytes: pdf('skannad') }, 'test');
    expect((await registerInvoice(db, IDS.alfa, c.documentId, facts4711(), sources4711(), 'test')).duplicate).toBe(true);
  });

  it('regel som inte är godkänd ger granskning, och konsultens godkännande bokför', async () => {
    await setupAutoRule('suggest');
    const r = await ingest();
    expect(r.decision.outcome).toBe('consultant');
    expect(r.decision.reasons).toEqual(['RULE_NOT_AUTO']);
    const inv = await invoice(r.invoiceId);
    await approve(db, ERIK, IDS.alfa, r.proposalId, { expectedVersion: inv.version });
    await worker.runOnce();
    expect(ledger.invoices).toHaveLength(1);
    expect((await intent(r.invoiceId)).approved_by).toBe(IDS.erik);
  });

  it('ett ändrat konto ger en signal men ändrar inte regeln', async () => {
    await setupAutoRule('suggest');
    const r = await ingest();
    await approve(db, ERIK, IDS.alfa, r.proposalId, { expectedVersion: (await invoice(r.invoiceId)).version, account: 5410 });
    expect((await intent(r.invoiceId)).payload.supplierInvoice.lines[0]).toEqual({ account: 5410, debitOre: 800000, creditOre: 0 });
    expect((await owner.query('SELECT account, version FROM rule_versions')).rows).toEqual([{ account: 6110, version: 1 }]);
    expect((await owner.query("SELECT count(*)::int AS n FROM audit_events WHERE entity = 'rule_signal'")).rows[0].n).toBe(1);
  });
});

describe('timeout och krasch ger aldrig dubbelbokning', () => {
  it('timeout efter att Fortnox skapat fakturan: hittas via marker, skickas inte igen', async () => {
    await setupAutoRule();
    const r = await ingest();
    ledger.failNextCreate = 'timeout_after_create';
    await worker.runOnce();
    expect((await intent(r.invoiceId)).state).toBe('unknown');
    await worker.runOnce();
    expect((await intent(r.invoiceId)).state).toBe('booked');
    expect(ledger.createCalls).toBe(1);
    expect(ledger.invoices).toHaveLength(1);
  });

  it('timeout innan fakturan skapades: söker två gånger, skickar sedan en gång till', async () => {
    await setupAutoRule();
    const r = await ingest();
    ledger.failNextCreate = 'timeout_before_create';
    await worker.runOnce(); // skickas, timeout
    await worker.runOnce(); // sökning 1, ingen träff
    expect((await intent(r.invoiceId)).state).toBe('unknown');
    await worker.runOnce(); // sökning 2, ingen träff, nytt försök tillåts
    expect((await intent(r.invoiceId)).state).toBe('planned');
    await worker.runOnce(); // skickas igen
    expect((await intent(r.invoiceId)).state).toBe('booked');
    expect(ledger.createCalls).toBe(2);
    expect(ledger.invoices).toHaveLength(1);
  });

  it('worker som dog mitt i anropet: raden blir unknown och stäms av', async () => {
    await setupAutoRule();
    const r = await ingest();
    await ledger.createSupplierInvoice((await intent(r.invoiceId)).payload.supplierInvoice, '1', (await intent(r.invoiceId)).marker);
    ledger.createCalls = 0;
    await owner.query("UPDATE booking_intents SET state = 'sending', send_attempts = 1, lease_until = now() - interval '1 minute'");
    await worker.runOnce(); // sending → unknown
    await worker.runOnce(); // sökning hittar fakturan
    expect((await intent(r.invoiceId)).state).toBe('booked');
    expect(ledger.createCalls).toBe(0);
    expect(ledger.invoices).toHaveLength(1);
  });

  it('två workers samtidigt skapar bara en faktura', async () => {
    await setupAutoRule();
    await ingest();
    ledger.createDelayMs = 200;
    const w2 = new OutboxWorker(db, () => ledger, store, { reconcileGraceMs: 0 });
    await Promise.all([worker.runOnce(), w2.runOnce()]);
    expect(ledger.createCalls).toBe(1);
    expect(ledger.invoices).toHaveLength(1);
  });

  it('tydligt nej från Fortnox: failed och tillbaka till konsultens kö', async () => {
    await setupAutoRule();
    const r = await ingest();
    ledger.failNextCreate = 'reject';
    await worker.runOnce();
    const i = await intent(r.invoiceId);
    expect(i.state).toBe('failed');
    expect(i.last_error).toContain('Kontot 9999');
    expect((await invoice(r.invoiceId)).status).toBe('awaiting_review');
  });
});

describe('samtidighet, blockering och regler', () => {
  it('två konsulter som godkänner samtidigt ger en bokning och en konflikt', async () => {
    await setupAutoRule('suggest');
    const r = await ingest();
    const v = (await invoice(r.invoiceId)).version;
    const res = await Promise.allSettled([
      approve(db, ERIK, IDS.alfa, r.proposalId, { expectedVersion: v }),
      approve(db, SARA, IDS.alfa, r.proposalId, { expectedVersion: v }),
    ]);
    expect(res.filter((x) => x.status === 'fulfilled')).toHaveLength(1);
    const rejected = res.find((x) => x.status === 'rejected') as PromiseRejectedResult;
    expect(rejected.reason).toBeInstanceOf(ConflictError);
    expect((await owner.query('SELECT count(*)::int AS n FROM booking_intents')).rows[0].n).toBe(1);
  });

  it('ändrat bankgiro blockerar tills en människa bekräftat det', async () => {
    const supplierId = await setupAutoRule();
    const r = await ingest(facts4711({ invoiceNo: '8812', bankgiro: '5555-9876', netOre: 1000000, vatOre: 250000, totalOre: 1250000 }));
    expect(r.decision.outcome).toBe('block');
    await expect(approve(db, ERIK, IDS.alfa, r.proposalId, { expectedVersion: (await invoice(r.invoiceId)).version })).rejects.toBeInstanceOf(NotAllowedError);
    await confirmBankDetails(db, ERIK, IDS.alfa, supplierId, '5555-9876');
    const again = await propose(db, ledger, IDS.alfa, r.invoiceId, 'test');
    expect(again.decision.outcome).toBe('auto');
  });

  it('låst period blockerar', async () => {
    await setupAutoRule();
    ledger.locked = '2026-11-30';
    expect((await ingest()).decision.reasons).toContain('PERIOD_LOCKED');
  });

  it('den som föreslår en regel får inte godkänna den', async () => {
    const supplierId = await createSupplier(db, ERIK, IDS.alfa, { orgnr: '556000-0001', name: 'Nordisk Kontorsservice AB' });
    const { ruleVersionId } = await proposeRuleVersion(db, ERIK, IDS.alfa, supplierId, { account: 6110, vatRate: 25, mode: 'suggest' });
    await expect(approveRuleVersion(db, ERIK, IDS.alfa, ruleVersionId, 'auto')).rejects.toBeInstanceOf(NotAllowedError);
    await expect(owner.query(`UPDATE rule_versions SET approved_by = proposed_by, mode = 'auto'`)).rejects.toThrow(/check/);
  });
});

describe('åtskilda bolag och logg', () => {
  it('en session för Beta ser inte Alfas fakturor och kan inte skriva till Alfa', async () => {
    await setupAutoRule();
    await ingest();
    const seen = await withClients(db, [IDS.beta], async (tx) => (await tx.query('SELECT count(*)::int AS n FROM invoices')).rows[0].n);
    expect(seen).toBe(0);
    await expect(
      withClients(db, [IDS.beta], (tx) => tx.query("INSERT INTO suppliers (client_id, orgnr, name) VALUES ($1, '1', 'x')", [IDS.alfa])),
    ).rejects.toThrow(/row-level security/);
  });

  it('loggen går inte att ändra', async () => {
    await setupAutoRule();
    await expect(owner.query("UPDATE audit_events SET action = 'x'")).rejects.toThrow(/bara att lägga till/);
  });
});
