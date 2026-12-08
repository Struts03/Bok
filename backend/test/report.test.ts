import type pg from 'pg';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { buildApp } from '../src/api/server.js';
import type { Db } from '../src/db/pool.js';
import { advise, ruleCandidates, summarize, weekly, weekOf, type OutcomeRow } from '../src/domain/report.js';
import { ExtractionWorker } from '../src/extraction/worker.js';
import { registerDocument } from '../src/services/invoices.js';
import { approveRuleVersion, createSupplier, proposeRuleVersion } from '../src/services/rules.js';
import type { LocalDocumentStore } from '../src/storage/documents.js';
import { receiptPdf } from './fixtures/pdfs.js';
import { ERIK, FakeLedger, IDS, resetDb, SARA, tempStore } from './helpers.js';

let n = 0;
const row = (o: Partial<OutcomeRow> = {}): OutcomeRow => ({
  id: `i${n++}`, createdAt: '2026-12-07T10:00:00Z', status: 'booked', totalOre: 50_000, supplierId: 's1', supplierName: 'Telia Sverige AB',
  outcome: 'consultant', reasons: ['RULE_NOT_AUTO'], proposedAccount: 6212, ruleMode: 'suggest', approvedByHuman: true, accountChanged: false, autoError: false, ...o,
});
const autoRow = (o: Partial<OutcomeRow> = {}) => row({ outcome: 'auto', reasons: [], ruleMode: 'auto', approvedByHuman: false, ...o });

describe('utfall, rena funktioner', () => {
  it('räknar automatik, rätta och ändrade förslag', () => {
    const s = summarize([
      autoRow(), autoRow({ autoError: true }),
      row(), row({ accountChanged: true }), row({ proposedAccount: null, ruleMode: null, reasons: ['NO_RULE'] }),
      row({ status: 'rejected', approvedByHuman: null }), row({ status: 'awaiting_review', approvedByHuman: null }),
    ]);
    expect(s).toMatchObject({ invoices: 7, decided: 6, auto: 2, autoWrong: 1, reviewed: 3, reviewedUnchanged: 1, reviewedChanged: 1, reviewedWithoutProposal: 1, rejected: 1, waiting: 1 });
    expect(s.autoShare).toBeCloseTo(2 / 6);
    expect(s.proposalAccuracy).toBe(0.5);
  });

  it('kunde ha gått automatiskt: rätt förslag och bara en gräns i vägen', () => {
    const s = summarize([row({ reasons: ['OVER_CLIENT_LIMIT'] }), row({ reasons: ['OVER_CLIENT_LIMIT', 'AMOUNT_ANOMALY'] }), row({ reasons: ['OVER_RULE_LIMIT'], accountChanged: true })]);
    expect(s.couldHaveBeenAuto.map((x) => x.reasons)).toEqual([['OVER_CLIENT_LIMIT']]);
  });

  it('ett konto som anges när förslaget saknade konto räknas inte som ändrat', () => {
    const s = summarize([row({ proposedAccount: null, ruleMode: null, accountChanged: true })]);
    expect(s).toMatchObject({ reviewedChanged: 0, reviewedWithoutProposal: 1, proposalAccuracy: null });
  });

  it('veckor börjar på måndag, och tomma veckor finns med', () => {
    expect(weekOf('2026-12-06T23:00:00Z')).toBe('2026-11-30');
    expect(weekOf('2026-12-07T08:00:00Z')).toBe('2026-12-07');
    const w = weekly([autoRow(), row({ createdAt: '2026-11-25T10:00:00Z' })], 3, new Date('2026-12-08T12:00:00Z'));
    expect(w.map((x) => [x.week, x.invoices, x.auto])).toEqual([['2026-11-23', 1, 0], ['2026-11-30', 0, 0], ['2026-12-07', 1, 1]]);
  });

  it('regelkandidater: tre rätta förslag i rad utan ändring', () => {
    const rows = [row(), row(), row(), row({ supplierId: 's2', supplierName: 'Adobe' }), row({ supplierId: 's2', supplierName: 'Adobe' }), row({ supplierId: 's2', supplierName: 'Adobe', accountChanged: true }), row({ supplierId: 's2', supplierName: 'Adobe' })];
    expect(ruleCandidates(rows)).toEqual([{ supplierId: 's1', supplierName: 'Telia Sverige AB', streak: 3 }]);
  });

  it('råd: fel efter automatik först, för lite data, regel och gräns', () => {
    const ctx = { autoLimitOre: 100_000, days: 30 };
    const few = [autoRow({ autoError: true }), row()];
    expect(advise(summarize(few), few, ctx).map((a) => a.level)).toEqual(['block', 'info']);
    expect(advise(summarize(few), few, ctx)[0]!.text).toContain('1 automatisk bokning var fel (Telia Sverige AB)');

    const rows = [
      ...Array.from({ length: 6 }, () => autoRow({ supplierId: 'x', supplierName: 'Fortum' })),
      row(), row(), row(),
      row({ supplierId: 's3', supplierName: 'Bygghandeln', ruleMode: 'auto', reasons: ['OVER_CLIENT_LIMIT'], totalOre: 180_000 }),
      row({ supplierId: 's3', supplierName: 'Bygghandeln', ruleMode: 'auto', reasons: ['OVER_CLIENT_LIMIT'], totalOre: 230_000 }),
      row({ supplierId: 's3', supplierName: 'Bygghandeln', ruleMode: 'auto', reasons: ['OVER_CLIENT_LIMIT'], totalOre: 120_000 }),
    ];
    const a = advise(summarize(rows), rows, ctx);
    expect(a.map((x) => [x.level, x.action])).toEqual([['ok', 'suppliers'], ['ok', 'settings']]);
    expect(a[0]!.text).toBe('Förslaget för Telia Sverige AB har stämt 3 av 3 gånger. Regeln kan bli automatisk.');
    expect(a[1]!.text.replace(/\u00a0/g, ' ')).toBe('Med gränsen 2 500 kr hade 3 underlag till gått automatiskt, och förslaget var rätt på alla. Gränsen är 1 000 kr nu.');
    // Ett ändrat konto stoppar rådet om högre gräns.
    const withChange = [...rows, row({ supplierId: 's4', supplierName: 'Elgiganten', accountChanged: true })];
    expect(advise(summarize(withChange), withChange, ctx).some((x) => x.action === 'settings')).toBe(false);
  });
});

let db: Db;
let owner: pg.Client;
let store: LocalDocumentStore;
let ledger: FakeLedger;
let app: ReturnType<typeof buildApp>;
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

let k = 0;
async function receipt() {
  const bytes = await receiptPdf({ receiptNo: String(70000 + k++) });
  const { documentId } = await registerDocument(db, store, IDS.alfa, { filename: 'k.pdf', mime: 'application/pdf', channel: 'upload', bytes }, 'test');
  const r = await extraction.process(documentId, IDS.alfa);
  if (r.status !== 'invoice') throw new Error(JSON.stringify(r));
  return r;
}
const report = async (days = 30) => (await app.inject({ method: 'GET', url: `/clients/${IDS.alfa}/report?days=${days}`, headers: erik })).json();

describe('utfall och fel efter automatik', () => {
  it('automatisk bokning markeras som fel: regeln går tillbaka till förslag och rapporten visar det', async () => {
    const supplierId = await createSupplier(db, ERIK, IDS.alfa, SELLER);
    const { ruleVersionId } = await proposeRuleVersion(db, ERIK, IDS.alfa, supplierId, { account: 5410, vatRate: 25, limitOre: 500_000, mode: 'suggest' });
    await approveRuleVersion(db, SARA, IDS.alfa, ruleVersionId, 'auto');

    const a = await receipt();
    expect(a.outcome).toBe('auto');
    const wrong = await app.inject({ method: 'POST', url: `/clients/${IDS.alfa}/invoices/${a.invoiceId}/auto-error`, headers: erik, payload: { kind: 'account', note: 'Ska vara 5460, förbrukningsmaterial' } });
    expect(wrong.json()).toEqual({ rulePaused: true });
    expect((await app.inject({ method: 'POST', url: `/clients/${IDS.alfa}/invoices/${a.invoiceId}/auto-error`, headers: erik, payload: { kind: 'account' } })).statusCode).toBe(422);
    const t = (await app.inject({ method: 'GET', url: `/clients/${IDS.alfa}/invoices/${a.invoiceId}`, headers: erik })).json();
    expect(t.autoError).toMatchObject({ kind: 'account', note: 'Ska vara 5460, förbrukningsmaterial', reported_by: 'Erik H.' });

    // Nästa kvitto från samma leverantör går inte automatiskt.
    const b = await receipt();
    expect(b.outcome).toBe('consultant');
    expect(b.reasons).toContain('RULE_NOT_AUTO');

    // Konsulten godkänner med annat konto: en mänsklig bokning går inte att markera som fel här.
    const tb = (await app.inject({ method: 'GET', url: `/clients/${IDS.alfa}/invoices/${b.invoiceId}`, headers: erik })).json();
    await app.inject({ method: 'POST', url: `/clients/${IDS.alfa}/proposals/${tb.proposals.at(-1).id}/approve`, headers: erik, payload: { expectedVersion: tb.invoice.version, account: 5460 } });
    const human = await app.inject({ method: 'POST', url: `/clients/${IDS.alfa}/invoices/${b.invoiceId}/auto-error`, headers: erik, payload: { kind: 'other' } });
    expect(human.statusCode).toBe(422);

    const r = await report();
    expect(r.summary).toMatchObject({ invoices: 2, auto: 1, autoWrong: 1, reviewed: 1, reviewedChanged: 1, reviewedUnchanged: 0 });
    expect(r.errors).toMatchObject([{ kind: 'account', supplier_name: 'Hörnets Järn & Färg AB', total_ore: 34900, reported_by: 'Erik H.' }]);
    expect(r.advice[0]).toMatchObject({ level: 'block', action: 'suppliers' });
    expect(r.weeks).toHaveLength(8);
    expect(r.documents).toMatchObject({ total: 2, readWithoutHelp: 2, byChannel: { upload: 2 } });
  });

  it('perioden är 7, 30 eller 90 dagar, och andra bolag syns inte', async () => {
    expect((await app.inject({ method: 'GET', url: `/clients/${IDS.alfa}/report?days=12`, headers: erik })).statusCode).toBe(400);
    await receipt();
    expect((await report(7)).summary.invoices).toBe(1);
    expect((await app.inject({ method: 'GET', url: `/clients/${IDS.beta}/report?days=30`, headers: erik })).json().summary.invoices).toBe(0);
  });
});
