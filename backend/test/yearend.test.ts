import type pg from 'pg';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { buildApp } from '../src/api/server.js';
import type { Db } from '../src/db/pool.js';
import type { LedgerEntry } from '../src/domain/closing.js';
import type { HistoryVoucher } from '../src/domain/history.js';
import { fundAccount, fundYear, yearEnd, type YearEndInput } from '../src/domain/yearend.js';
import { FakeLedger, IDS, resetDb, tempStore } from './helpers.js';

const v = (id: string, date: string, rows: Array<[number, number, number]>): HistoryVoucher =>
  ({ externalId: id, date, description: id, referenceType: 'MANUAL', rows: rows.map(([account, debitOre, creditOre]) => ({ account, debitOre, creditOre })) });

/** Ett år med försäljning, kostnader, ett inventarieköp i juli, ej avdragsgill representation och skattefri ränta. */
const year = (y: number): HistoryVoucher[] => [
  v(`${y}:A1`, `${y}-03-15`, [[1510, 62_500_000, 0], [3001, 0, 50_000_000], [2611, 0, 12_500_000]]),
  v(`${y}:A2`, `${y}-04-02`, [[6540, 10_000_000, 0], [2641, 2_500_000, 0], [1930, 0, 12_500_000]]),
  v(`${y}:A3`, `${y}-05-20`, [[6072, 200_000, 0], [1930, 0, 200_000]]),
  v(`${y}:A4`, `${y}-07-01`, [[1220, 2_400_000, 0], [2641, 600_000, 0], [1930, 0, 3_000_000]]),
  v(`${y}:A5`, `${y}-11-30`, [[1630, 30_000, 0], [8314, 0, 30_000]]),
];
const accounts = [
  { number: 1220, name: 'Inventarier', ibOre: 6_000_000 },
  { number: 1229, name: 'Ackumulerade avskrivningar på inventarier', ibOre: -1_200_000 },
  { number: 1930, name: 'Företagskonto', ibOre: 10_000_000 },
  { number: 2099, name: 'Årets resultat', ibOre: -5_000_000 },
  { number: 2120, name: 'Periodiseringsfond 2020', ibOre: -1_000_000 },
  { number: 2121, name: 'Periodiseringsfond 2021', ibOre: -2_000_000 },
];
const entries = (vs: HistoryVoucher[]): LedgerEntry[] => vs.flatMap((x) => x.rows.map((r) => ({ voucher: x.externalId, date: x.date, ...r })));
const input: YearEndInput = {
  year: { from: '2026-01-01', to: '2026-12-31' }, accounts, rows: entries(year(2026)),
  accruals: [{ kind: 'prepaid_cost', account: 6540, amountOre: 1_200_000, text: 'Licens jan–jun 2027' }],
  lossCarryForwardOre: 0, govRatePct: 2.5, fundAllocation: 'max', depreciate: true,
};

describe('bokslut', () => {
  it('räknar avskrivningar, periodiseringsfond och bolagsskatt', () => {
    const r = yearEnd(input);
    // Inventarier: 60 000 kr ingående skrivs av ett helt år, köpet i juli ett halvt. 20 % per år.
    expect(r.assets).toMatchObject([{ acc: 1229, cost: 7832, depreciationOre: 1_200_000 + 240_000 }]);
    expect(r.figures).toEqual({
      resultBeforeDispOre: 50_000_000 + 30_000 - 10_000_000 - 200_000 - 1_440_000 + 1_200_000,
      // + återförd fond 2020, + representation, − skattefri ränta, + schablonintäkt 2,5 % av 30 000 kr
      surplusBeforeFundOre: 40_835_000,
      maxFundOre: 10_208_700,
      fundOre: 10_208_700,
      taxableOre: 30_620_000,
      taxOre: 6_307_700,
      resultAfterTaxOre: 39_590_000 + 1_000_000 - 10_208_700 - 6_307_700,
      newLossOre: 0,
      schablonOre: 75_000,
    });
    expect(r.vouchers.map((x) => x.key)).toEqual(['depreciation', 'accruals', 'funds', 'tax', 'result']);
    for (const x of r.vouchers) expect(x.lines.reduce((s, l) => s + l.debitOre - l.creditOre, 0)).toBe(0);
    expect(r.vouchers.find((x) => x.key === 'funds')!.lines).toEqual([
      { account: 2120, debitOre: 1_000_000, creditOre: 0 }, { account: 8819, debitOre: 0, creditOre: 1_000_000 },
      { account: 8811, debitOre: 10_208_700, creditOre: 0 }, { account: 2126, debitOre: 0, creditOre: 10_208_700 },
    ]);
    expect(r.warnings.join(' ')).toMatch(/Periodiseringsfonden från 2020 måste återföras/);
    expect(r.warnings.join(' ')).toMatch(/står kvar på 2099/);
    expect(r.done).toBe(false);
    expect(fundAccount(2026)).toBe(2126);
    expect(fundYear(2121)).toBe(2021);
  });

  it('vill ha statslåneräntan när det finns fonder, och gör ingen avsättning vid förlust', () => {
    expect(yearEnd({ ...input, govRatePct: null }).needs[0]).toMatch(/statslåneräntan den 30 november 2025/);
    // Utan ingående inventarier skrivs bara köpet av. Underskottet från i fjol är större än årets överskott.
    const loss = yearEnd({ ...input, accounts: [], lossCarryForwardOre: 60_000_000 });
    const book = 50_000_000 + 30_000 - 10_000_000 - 200_000 - 240_000 + 1_200_000;
    expect(loss.figures).toMatchObject({ resultBeforeDispOre: book, fundOre: 0, taxOre: 0, newLossOre: 60_000_000 - (book + 200_000 - 30_000) });
    expect(loss.vouchers.find((x) => x.key === 'tax')).toBeUndefined();
    expect(loss.vouchers.find((x) => x.key === 'funds')).toBeUndefined();
    // Bokföringen visar ändå vinst: den förs till 2099.
    expect(loss.vouchers.find((x) => x.key === 'result')!.lines).toEqual([{ account: 8999, debitOre: book, creditOre: 0 }, { account: 2099, debitOre: 0, creditOre: book }]);
  });

  it('ett år med bokförd skatt är redan avslutat', () => {
    const rows = [...input.rows, { voucher: 'X', date: '2026-12-31', account: 8910, debitOre: 100, creditOre: 0 }, { voucher: 'X', date: '2026-12-31', account: 2512, debitOre: 0, creditOre: 100 }];
    expect(yearEnd({ ...input, rows }).done).toBe(true);
  });
});

describe('bokslut via API', () => {
  let db: Db;
  let owner: pg.Client;
  let ledger: FakeLedger;
  let app: ReturnType<typeof buildApp>;
  const erik = { 'x-user-id': IDS.erik };
  const url = `/clients/${IDS.alfa}`;

  beforeEach(async () => {
    if (db) await db.end();
    if (owner) await owner.end();
    ({ db, owner } = await resetDb());
    ledger = new FakeLedger();
    ledger.years = [{ id: '2025', from: '2025-01-01', to: '2025-12-31' }, { id: '2026', from: '2026-01-01', to: '2026-12-31' }];
    ledger.accountPlan = { '2025': accounts.map((a) => ({ ...a, sru: null })), '2026': [] };
    ledger.yearVoucherList = year(2025);
    app = buildApp({ devAuth: true, db, store: await tempStore(), ledgerFor: () => ledger, stateSecret: 'test-secret' });
    await app.inject({ method: 'POST', url: `${url}/ledger/sync`, headers: erik });
    for (let i = 0; i < 100; i++) {
      const c = (await app.inject({ method: 'GET', url: `${url}/closing`, headers: erik })).json();
      if (c.sync?.status !== 'running') break;
      await new Promise((r) => setTimeout(r, 20));
    }
  });
  afterAll(async () => {
    await db?.end();
    await owner?.end();
  });

  it('sparar utkastet, bokför bokslutet en gång och klarar ett avbrott', async () => {
    const s = (await app.inject({ method: 'GET', url: `${url}/year-end`, headers: erik })).json();
    expect(s).toMatchObject({ year: { id: '2025' }, phase: 'ready' });
    expect(s.needs[0]).toMatch(/statslåneräntan/);
    expect((await app.inject({ method: 'POST', url: `${url}/year-end/2025/post`, headers: erik })).statusCode).toBe(422);

    const draft = { ...input, year: undefined, accounts: undefined, rows: undefined };
    const saved = (await app.inject({ method: 'PUT', url: `${url}/year-end/2025`, headers: erik, payload: draft })).json();
    // 2025: fonden från 2020 behöver inte återföras förrän 2026, så skatten blir lägre än i domäntestet.
    expect(saved).toMatchObject({ updatedBy: 'Erik H.', needs: [], figures: { taxOre: 6_153_200 } });
    expect((await app.inject({ method: 'PUT', url: `${url}/year-end/2025`, headers: erik, payload: { ...draft, govRatePct: 99 } })).statusCode).toBe(400);

    // Fortnox svarar inte på den andra verifikationen, men den skapades.
    ledger.failNextVoucher = false;
    let calls = 0;
    const orig = ledger.createVoucher.bind(ledger);
    ledger.createVoucher = async (p, m) => { if (++calls === 2) ledger.failNextVoucher = true; return orig(p, m); };
    const first = (await app.inject({ method: 'POST', url: `${url}/year-end/2025/post`, headers: erik })).json();
    expect(first).toMatchObject({ status: 'failed', refs: ['A1', null, null, null, null] });
    expect(ledger.vouchers).toHaveLength(2);

    // Utkastet går inte att ändra när något redan finns i Fortnox. Nytt försök hittar den andra och skapar resten.
    expect((await app.inject({ method: 'PUT', url: `${url}/year-end/2025`, headers: erik, payload: draft })).statusCode).toBe(409);
    const again = (await app.inject({ method: 'POST', url: `${url}/year-end/2025/post`, headers: erik })).json();
    expect(again).toEqual({ status: 'done', refs: ['A1', 'A2', 'A3', 'A4', 'A5'] });
    expect(ledger.vouchers).toHaveLength(5);
    expect(ledger.vouchers[3]!.description).toMatch(/^Beräknad bolagsskatt 2025 · ref bokslut-/);
    expect((await app.inject({ method: 'POST', url: `${url}/year-end/2025/post`, headers: erik })).statusCode).toBe(409);

    // Innevarande år kan förhandsvisas men inte bokföras.
    const cur = (await app.inject({ method: 'GET', url: `${url}/year-end?year=2026`, headers: erik })).json();
    expect(cur.phase).toBe('preview');
    expect((await app.inject({ method: 'POST', url: `${url}/year-end/2026/post`, headers: erik })).json().error).toMatch(/slutar 2026-12-31/);
  });
});
