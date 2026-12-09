import type pg from 'pg';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import type { Db } from '../src/db/pool.js';
import { OutboxWorker } from '../src/outbox/worker.js';
import { fortnoxInboxStatus, importFortnoxInbox } from '../src/services/fortnox-inbox.js';
import { propose, registerDocument, registerInvoice } from '../src/services/invoices.js';
import { approveRuleVersion, createSupplier, proposeRuleVersion } from '../src/services/rules.js';
import type { LocalDocumentStore } from '../src/storage/documents.js';
import { ERIK, facts4711, FakeLedger, IDS, resetDb, SARA, sources4711, tempStore } from './helpers.js';

let db: Db;
let owner: pg.Client;
let store: LocalDocumentStore;
let ledger: FakeLedger;
let worker: OutboxWorker;
const pdf = (s: string) => Buffer.from(`%PDF-1.4 syntetisk ${s}`);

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

async function autoRule() {
  const supplierId = await createSupplier(db, ERIK, IDS.alfa, { orgnr: '556000-0001', name: 'Nordisk Kontorsservice AB', bankgiro: '5555-1234' });
  const { ruleVersionId } = await proposeRuleVersion(db, ERIK, IDS.alfa, supplierId, { account: 6110, vatRate: 25, mode: 'suggest' });
  await approveRuleVersion(db, SARA, IDS.alfa, ruleVersionId, 'auto');
}

/** Tolkningen, som extraktionsworkern annars gör. */
async function interpret(documentId: string) {
  const f = facts4711({ channel: 'fortnox' });
  const { invoiceId } = await registerInvoice(db, IDS.alfa, documentId, f, sources4711(f), 'test');
  return { invoiceId, ...(await propose(db, ledger, IDS.alfa, invoiceId, 'test')) };
}
const docs = async () => (await owner.query('SELECT id, filename, channel, ledger_file_id FROM documents ORDER BY received_at')).rows;

describe('Fortnox inkorg', () => {
  it('hämtar PDF:er en gång, hoppar över andra filer och kopplar inkorgens fil vid bokföring', async () => {
    ledger.inbox = [
      { id: 'f1', name: 'faktura_4711.pdf', folder: 'Leverantörsfakturor', bytes: pdf('4711') },
      { id: 'f2', name: 'avtal.docx', folder: 'Inkorgen', bytes: Buffer.from('docx') },
    ];
    const r = await importFortnoxInbox(db, store, ledger, IDS.alfa);
    expect(r).toMatchObject({ supported: true, inInbox: 2, imported: 1, handledInFortnox: 0 });
    expect(r.skipped).toEqual([{ name: 'avtal.docx', reason: 'Bara PDF och bilder (JPG, PNG) läses in' }]);
    expect(await docs()).toEqual([expect.objectContaining({ filename: 'faktura_4711.pdf', channel: 'fortnox', ledger_file_id: 'f1' })]);

    // Andra gången: inget nytt.
    expect((await importFortnoxInbox(db, store, ledger, IDS.alfa)).imported).toBe(0);
    expect(await docs()).toHaveLength(1);
    const st = await fortnoxInboxStatus(db, IDS.alfa);
    expect(st.checkedAt).not.toBeNull();
    expect(st.skipped).toEqual([{ name: 'avtal.docx', reason: 'Bara PDF och bilder (JPG, PNG) läses in', folder: 'Inkorgen' }]);

    await autoRule();
    const p = await interpret((await docs())[0].id);
    expect(p.decision.outcome).toBe('auto');
    await worker.runOnce();
    expect(ledger.invoices).toHaveLength(1);
    expect(ledger.connectedFiles).toEqual(['f1']);
    expect(ledger.inbox.map((f) => f.id)).toEqual(['f2']);

    // Filen har lämnat inkorgen för att Bok kopplade den: det stoppar ingenting.
    expect((await importFortnoxInbox(db, store, ledger, IDS.alfa)).handledInFortnox).toBe(0);
    expect((await owner.query('SELECT status FROM invoices')).rows[0].status).toBe('booked');
  });

  it('ett underlag som kopplats direkt i Fortnox stoppas i Bok', async () => {
    ledger.inbox = [{ id: 'f1', name: 'faktura_4711.pdf', folder: 'Leverantörsfakturor', bytes: pdf('4711') }];
    await importFortnoxInbox(db, store, ledger, IDS.alfa);
    const p = await interpret((await docs())[0].id);
    expect(p.decision.outcome).not.toBe('auto');
    // Någon bokför den i Fortnox: filen lämnar inkorgen.
    ledger.inbox = [];
    const r = await importFortnoxInbox(db, store, ledger, IDS.alfa);
    expect(r.handledInFortnox).toBe(1);
    expect((await owner.query('SELECT status FROM invoices')).rows[0].status).toBe('duplicate');
    expect((await owner.query("SELECT count(*)::int AS n FROM audit_events WHERE action = 'handled_in_fortnox'")).rows[0].n).toBe(2);
  });

  it('samma fil som redan kommit via e-post blir inget nytt underlag, men kopplas från inkorgen', async () => {
    const { documentId } = await registerDocument(db, store, IDS.alfa, { filename: 'mejl.pdf', mime: 'application/pdf', channel: 'email', bytes: pdf('4711') }, 'test');
    ledger.inbox = [{ id: 'f9', name: 'faktura_4711.pdf', folder: 'Leverantörsfakturor', bytes: pdf('4711') }];
    expect((await importFortnoxInbox(db, store, ledger, IDS.alfa)).imported).toBe(0);
    expect(await docs()).toEqual([expect.objectContaining({ id: documentId, channel: 'email', ledger_file_id: 'f9' })]);
  });

  it('en leverantörsfaktura som redan finns i Fortnox bokförs inte igen', async () => {
    await autoRule();
    ledger.suppliers.push({ no: '1', orgnr: '556000-0001' });
    ledger.invoices.push({ givenNumber: '900', supplierNo: '1', invoiceNo: '4711', totalOre: 1_000_000, comments: 'registrerad för hand', booked: true, files: [] });
    const { documentId } = await registerDocument(db, store, IDS.alfa, { filename: 'f.pdf', mime: 'application/pdf', channel: 'email', bytes: pdf('x') }, 'test');
    const p = await interpret(documentId);
    expect(p.decision.outcome).toBe('auto');
    await worker.runOnce();
    expect(ledger.invoices).toHaveLength(1);
    expect(ledger.invoices[0]!.files).toEqual(['f.pdf']);
    expect((await owner.query('SELECT state, ledger_ref FROM booking_intents')).rows[0]).toMatchObject({ state: 'booked', ledger_ref: { givenNumber: '900' } });
  });

  it('ett kvitto vars fil försvunnit ur inkorgen skapar ingen verifikation', async () => {
    ledger.inbox = [{ id: 'k1', name: 'kvitto.pdf', folder: 'Verifikationer', bytes: pdf('kvitto') }];
    await importFortnoxInbox(db, store, ledger, IDS.alfa);
    const docId = (await docs())[0].id;
    // En planerad verifikation för underlaget, och sedan kopplas filen i Fortnox innan utkorgen hinner.
    await owner.query(
      `INSERT INTO booking_intents (client_id, marker, kind, state, payload) VALUES ($1, 'bok-test', 'voucher', 'planned', $2)`,
      [IDS.alfa, JSON.stringify({ documentId: docId, voucher: { series: 'A', date: '2026-11-03', description: 'Kvitto', lines: [{ account: 6110, debitOre: 100, creditOre: 0 }, { account: 1930, debitOre: 0, creditOre: 100 }] } })],
    );
    ledger.inbox = [];
    await worker.runOnce();
    expect(ledger.vouchers).toHaveLength(0);
    const row = (await owner.query('SELECT state, last_error FROM booking_intents')).rows[0];
    expect(row.state).toBe('failed');
    expect(row.last_error).toMatch(/inte längre i Fortnox inkorg/);
  });
});
