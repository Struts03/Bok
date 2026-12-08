import type pg from 'pg';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { buildApp } from '../src/api/server.js';
import type { Db } from '../src/db/pool.js';
import { boxFor, deadlineFor, periodContaining, recentPeriods, vatBoxes, wholeKr } from '../src/domain/vat.js';
import { FakeLedger, IDS, resetDb, tempStore } from './helpers.js';

/** Försäljning 10 000 kr + 25 % moms, och ett köp från ett EU-land med omvänd skattskyldighet. */
const rows = [
  { account: 1510, debitOre: 1250000, creditOre: 0 }, { account: 3001, debitOre: 0, creditOre: 1000000 }, { account: 2611, debitOre: 0, creditOre: 250000 },
  { account: 6540, debitOre: 200000, creditOre: 0 }, { account: 2641, debitOre: 50000, creditOre: 0 }, { account: 1930, debitOre: 0, creditOre: 250000 },
  { account: 6540, debitOre: 100000, creditOre: 0 }, { account: 2645, debitOre: 25000, creditOre: 0 }, { account: 2614, debitOre: 0, creditOre: 25000 }, { account: 1930, debitOre: 0, creditOre: 100000 },
];

describe('momsperioder', () => {
  it('deadlines enligt Skatteverket', () => {
    expect(deadlineFor('quarter', '2026-03-31')).toBe('2026-05-12');
    expect(deadlineFor('quarter', '2026-06-30')).toBe('2026-08-17');
    expect(deadlineFor('quarter', '2026-12-31')).toBe('2027-02-12');
    expect(deadlineFor('month', '2026-11-30')).toBe('2027-01-17');
    expect(deadlineFor('month', '2026-10-31')).toBe('2026-12-12');
    expect(deadlineFor('year', '2026-12-31')).toBe('2027-02-26');
  });

  it('perioder bakåt i tiden', () => {
    expect(periodContaining('quarter', '2026-12-08')).toMatchObject({ start: '2026-10-01', end: '2026-12-31', label: 'kvartal 4 2026 (okt–dec)' });
    expect(periodContaining('month', '2028-02-10')).toMatchObject({ start: '2028-02-01', end: '2028-02-29' });
    expect(recentPeriods('quarter', '2026-02-01', 3).map((p) => p.start)).toEqual(['2026-01-01', '2025-10-01', '2025-07-01']);
  });
});

describe('momsdeklarationens rutor', () => {
  it('räknas ur kontona enligt BAS', () => {
    expect([boxFor(2611), boxFor(2614), boxFor(2615), boxFor(2621), boxFor(2641), boxFor(2645), boxFor(3001), boxFor(3308), boxFor(6540)])
      .toEqual(['10', '30', '60', '11', '48', '48', '05', '39', null]);
    const r = vatBoxes(rows);
    expect(r.boxes).toEqual({ '05': 1000000, '10': 250000, '30': 25000, '48': 75000, '49': 200000 });
    expect(r.toPayOre).toBe(200000);
    expect(wholeKr(r.toPayOre)).toBe(2000);
    // Köpet från EU ligger på 6540, inte 4535: ruta 21 saknas och Bok varnar.
    expect(r.warnings[0]).toMatch(/ruta 30–32/);
  });

  it('inköp på rätt konto ger ingen varning', () => {
    const ok = rows.map((x) => (x.account === 6540 && x.debitOre === 100000 ? { ...x, account: 4535 } : x));
    const r = vatBoxes(ok);
    expect(r.boxes['21']).toBe(100000);
    expect(r.warnings).toEqual([]);
  });
});

describe('moms via API', () => {
  let db: Db;
  let owner: pg.Client;
  let ledger: FakeLedger;
  let app: ReturnType<typeof buildApp>;
  const erik = { 'x-user-id': IDS.erik };

  beforeEach(async () => {
    if (db) await db.end();
    if (owner) await owner.end();
    ({ db, owner } = await resetDb());
    ledger = new FakeLedger();
    app = buildApp({ devAuth: true, db, store: await tempStore(), ledgerFor: () => ledger, stateSecret: 'test-secret' });
  });
  afterAll(async () => {
    await db?.end();
    await owner?.end();
  });

  it('kontrollista och rutor för ett kvartal', async () => {
    ledger.ledgerRows = rows.map((r) => ({ ...r, date: '2026-08-14' }));
    const ov = (await app.inject({ method: 'GET', url: `/clients/${IDS.alfa}/vat`, headers: erik })).json();
    expect(ov.kind).toBe('quarter');
    expect(ov.periods).toHaveLength(4);

    const d = (await app.inject({ method: 'GET', url: `/clients/${IDS.alfa}/vat/2026-07-01`, headers: erik })).json();
    expect(d.period).toMatchObject({ start: '2026-07-01', end: '2026-09-30', deadline: '2026-11-12' });
    expect(d.report).toBeNull();
    expect(d.checklist.map((c: { level: string }) => c.level)).toContain('ok');

    const c = (await app.inject({ method: 'POST', url: `/clients/${IDS.alfa}/vat/2026-07-01/compute`, headers: erik })).json();
    expect(c.report).toMatchObject({ boxes: { '49': 200000 }, rows_count: 10, computed_by: 'Erik H.' });
    // Samma period igen ersätter beräkningen.
    await app.inject({ method: 'POST', url: `/clients/${IDS.alfa}/vat/2026-07-01/compute`, headers: erik });
    expect((await owner.query('SELECT count(*)::int AS n FROM vat_reports')).rows[0].n).toBe(1);

    // Månadsvis: inställningen styr perioderna.
    await app.inject({ method: 'PATCH', url: `/clients/${IDS.alfa}/settings`, headers: erik, payload: { vat_period: 'month' } });
    const m = (await app.inject({ method: 'GET', url: `/clients/${IDS.alfa}/vat/2026-08-01`, headers: erik })).json();
    expect(m.period).toMatchObject({ start: '2026-08-01', end: '2026-08-31', deadline: '2026-10-12' });
  });
});
