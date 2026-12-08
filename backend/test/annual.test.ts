import type pg from 'pg';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { buildApp } from '../src/api/server.js';
import type { Db } from '../src/db/pool.js';
import { balanceSheet, closingBalances, disposition, fixedAssetNote, incomeStatement, ink2r, ink2s, solidity } from '../src/domain/annual.js';
import type { LedgerEntry } from '../src/domain/closing.js';
import type { HistoryVoucher } from '../src/domain/history.js';
import { yearEnd } from '../src/domain/yearend.js';
import { FakeLedger, IDS, resetDb, tempStore } from './helpers.js';

const v = (id: string, date: string, rows: Array<[number, number, number]>): HistoryVoucher =>
  ({ externalId: id, date, description: id, referenceType: 'MANUAL', rows: rows.map(([account, debitOre, creditOre]) => ({ account, debitOre, creditOre })) });
const year = (y: number): HistoryVoucher[] => [
  v(`${y}:A1`, `${y}-03-15`, [[1510, 62_500_000, 0], [3001, 0, 50_000_000], [2611, 0, 12_500_000]]),
  v(`${y}:A2`, `${y}-04-02`, [[6540, 10_000_000, 0], [2641, 2_500_000, 0], [1930, 0, 12_500_000]]),
  v(`${y}:A3`, `${y}-05-20`, [[6072, 200_000, 0], [1930, 0, 200_000]]),
  v(`${y}:A4`, `${y}-07-01`, [[1220, 2_400_000, 0], [2641, 600_000, 0], [1930, 0, 3_000_000]]),
  v(`${y}:A5`, `${y}-11-30`, [[1630, 30_000, 0], [8314, 0, 30_000]]),
];
/** Ingående balanser som går jämnt ut. Föregående års resultat står kvar på 2099. */
const accounts = [
  { number: 1220, name: 'Inventarier', ibOre: 6_000_000, sru: '7215' },
  { number: 1229, name: 'Ack. avskrivningar inventarier', ibOre: -1_200_000, sru: '7215' },
  { number: 1930, name: 'Företagskonto', ibOre: 10_000_000, sru: '7281' },
  { number: 2081, name: 'Aktiekapital', ibOre: -2_500_000, sru: '7301' },
  { number: 2091, name: 'Balanserad vinst', ibOre: -4_300_000, sru: '7302' },
  { number: 2099, name: 'Årets resultat', ibOre: -5_000_000, sru: '7302' },
  { number: 2120, name: 'Periodiseringsfond 2020', ibOre: -1_000_000, sru: '7321' },
  { number: 2121, name: 'Periodiseringsfond 2021', ibOre: -2_000_000, sru: '7321' },
];
const entries = (vs: HistoryVoucher[]): LedgerEntry[] => vs.flatMap((x) => x.rows.map((r) => ({ voucher: x.externalId, date: x.date, ...r })));
const ye = yearEnd({ year: { from: '2026-01-01', to: '2026-12-31' }, accounts, rows: entries(year(2026)), accruals: [], lossCarryForwardOre: 0, govRatePct: 2.5, fundAllocation: 'max', depreciate: true });
const rows = [...entries(year(2026)), ...ye.vouchers.flatMap((x) => x.lines.map((l) => ({ voucher: x.key, date: x.date, ...l })))];

describe('årsredovisning', () => {
  const m = closingBalances(accounts, rows);
  const rr = incomeStatement(m, null);
  const result = rr.at(-1)!;

  it('resultaträkningen slutar i bokslutets resultat', () => {
    expect(result).toMatchObject({ label: 'Årets resultat', cur: ye.figures.resultAfterTaxOre, prev: null, total: true });
    expect(rr.map((x) => x.label)).toEqual([
      'Nettoomsättning', 'Övriga externa kostnader', 'Av- och nedskrivningar av materiella och immateriella anläggningstillgångar', 'Rörelseresultat',
      'Övriga ränteintäkter och liknande resultatposter', 'Resultat efter finansiella poster', 'Bokslutsdispositioner', 'Resultat före skatt', 'Skatt på årets resultat', 'Årets resultat',
    ]);
    expect(rr.find((x) => x.label === 'Övriga externa kostnader')!.cur).toBe(-10_200_000);
  });

  it('balansräkningen går jämnt ut, med fjolårets resultat som balanserat', () => {
    const br = balanceSheet(m, null, { cur: result.cur, prev: null });
    expect(br.totalAssets.cur).toBe(br.totalLiabilities.cur);
    expect(br.equity).toEqual({ bound: 2_500_000, retained: 9_300_000, result: ye.figures.resultAfterTaxOre });
    expect(br.liabilities.find((g) => g.group === 'Obeskattade reserver')!.lines).toEqual([{ label: 'Periodiseringsfonder', cur: 2_000_000 + ye.figures.fundOre, prev: null }]);
    expect(disposition(9_300_000 + result.cur, 5_000_000)).toMatchObject({ carriedOre: 9_300_000 + result.cur - 5_000_000, error: null });
    expect(disposition(100, 200).error).toMatch(/större än det fria/);
    expect(solidity(m, 2_500_000 + 9_300_000 + result.cur)).toBeGreaterThan(0);
  });

  it('not om inventarier och INK2', () => {
    expect(fixedAssetNote(accounts, rows, 1200, 1299, 0)).toEqual({ costIb: 6_000_000, bought: 2_400_000, sold: 0, costUb: 8_400_000, accIb: 1_200_000, depreciation: 1_440_000, accUb: 2_640_000, bookValue: 5_760_000 });
    const s = ink2s({ resultOre: result.cur, taxOre: ye.figures.taxOre, nonDeductibleOre: 200_000, taxFreeOre: 30_000, schablonOre: ye.figures.schablonOre, lossOre: 0 });
    // Överskottet i INK2S är bokslutets skattepliktiga överskott före avrundning.
    expect(s.page1).toEqual({ point: '1.1', label: 'Överskott av näringsverksamhet', ore: ye.figures.surplusBeforeFundOre - ye.figures.fundOre });
    expect(ye.figures.taxableOre).toBe(Math.floor((ye.figures.surplusBeforeFundOre - ye.figures.fundOre) / 10_000) * 10_000);
    expect(s.fields.map((f) => f.point)).toEqual(['4.1', '4.3a', '4.3c', '4.5c', '4.6a', '4.15']);
    const r = ink2r(accounts, m);
    expect(r.fields.find((f) => f.sru === '7215')).toEqual({ sru: '7215', ore: 5_760_000, accounts: [1220, 1229] });
    expect(r.missing).toContain(1510);
  });
});

describe('årsredovisning via API', () => {
  let db: Db;
  let owner: pg.Client;
  let app: ReturnType<typeof buildApp>;
  const erik = { 'x-user-id': IDS.erik };
  const url = `/clients/${IDS.alfa}`;

  beforeEach(async () => {
    if (db) await db.end();
    if (owner) await owner.end();
    ({ db, owner } = await resetDb());
    const ledger = new FakeLedger();
    ledger.years = [{ id: '2025', from: '2025-01-01', to: '2025-12-31' }];
    ledger.accountPlan = { '2025': accounts };
    ledger.yearVoucherList = year(2025);
    app = buildApp({ devAuth: true, db, store: await tempStore(), ledgerFor: () => ledger, stateSecret: 'test-secret' });
    await app.inject({ method: 'POST', url: `${url}/ledger/sync`, headers: erik });
    for (let i = 0; i < 100; i++) {
      if ((await app.inject({ method: 'GET', url: `${url}/closing`, headers: erik })).json().sync?.status !== 'running') break;
      await new Promise((r) => setTimeout(r, 20));
    }
  });
  afterAll(async () => {
    await db?.end();
    await owner?.end();
  });

  it('utkast med föreslaget bokslut, och texterna sparas', async () => {
    const r = (await app.inject({ method: 'GET', url: `${url}/annual-report`, headers: erik })).json();
    expect(r).toMatchObject({ year: { id: '2025' }, draft: true, company: { orgnr: expect.any(String) } });
    expect(r.balanceSheet.totalAssets.cur).toBe(r.balanceSheet.totalLiabilities.cur);
    expect(r.warnings.join(' ')).toMatch(/Bokslutet är inte bokfört/);
    expect(r.warnings.join(' ')).toMatch(/medelantalet anställda/);

    const inputs = { description: 'Bolaget bedriver konsultverksamhet inom IT.', seat: 'Stockholm', events: '', employees: 1, dividendOre: 1_000_000,
      signers: [{ name: 'Erik Holm', role: 'Styrelseledamot' }], signPlace: 'Stockholm' };
    const s = (await app.inject({ method: 'PUT', url: `${url}/annual-report/2025`, headers: erik, payload: inputs })).json();
    expect(s.inputs).toEqual(inputs);
    expect(s.disposition).toMatchObject({ dividendOre: 1_000_000, error: null });
    expect(s.warnings.join(' ')).not.toMatch(/anställda|säte|styrelsen/);
    expect((await app.inject({ method: 'PUT', url: `${url}/annual-report/2025`, headers: erik, payload: { ...inputs, employees: -1 } })).statusCode).toBe(400);
  });
});
